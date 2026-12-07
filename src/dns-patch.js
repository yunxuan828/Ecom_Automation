// src/dns-patch.js
//
// Workaround for hosts whose system DNS resolver/forwarder is unreliable.
// Reroutes dns.lookup() through dns.resolve* (which uses configured servers below),
// bypassing /etc/resolv.conf and the system resolver.
//
// Affects only the current Node.js process. Fixes outbound for: native fetch (undici),
// nodemailer (net), and any net/http/https client using hostnames.
//
// Does NOT affect: child processes spawned via execSync/execFileSync (they inherit OS DNS),
// or other applications on the host.
//
// To revert: delete the require("./dns-patch") line from src/index.js and src/dashboard/server.js.

const dns = require("node:dns");

const FALLBACK_SERVERS = ["1.1.1.1", "8.8.8.8"];

const resolver = new dns.promises.Resolver();
resolver.setServers(FALLBACK_SERVERS);

const originalLookup = dns.lookup;

function isIpLiteral(hostname) {
  if (!hostname || typeof hostname !== "string") return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
  if (hostname.includes(":")) return true;
  return false;
}

function isLoopbackName(hostname) {
  return hostname === "localhost" || hostname === "ip6-localhost" || hostname === "ip6-loopback";
}

function patchedLookup(hostname, options, callback) {
  if (typeof options === "function") {
    callback = options;
    options = {};
  }
  options = options || {};

  // Preserve native behavior for IP literals and loopback names — these resolve via /etc/hosts
  // and don't need DNS. Going through the resolver would break them.
  if (!hostname || isIpLiteral(hostname) || isLoopbackName(hostname)) {
    return originalLookup.call(dns, hostname, options, callback);
  }

  const wantFamily = options.family === 6 ? 6 : 4;
  const wantAll = options.all === true;
  const resolveFn = wantFamily === 6 ? "resolve6" : "resolve4";

  resolver[resolveFn](hostname).then(
    addresses => {
      if (!addresses || addresses.length === 0) {
        const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
        err.code = "ENOTFOUND";
        err.errno = -3008;
        err.syscall = "getaddrinfo";
        err.hostname = hostname;
        return callback(err);
      }
      if (wantAll) {
        callback(null, addresses.map(a => ({ address: a, family: wantFamily })));
      } else {
        callback(null, addresses[0], wantFamily);
      }
    },
    err => {
      // Resolver itself failed (1.1.1.1 unreachable, etc.) — fall back to OS lookup.
      // The OS lookup is likely broken too in this situation, so this may also fail,
      // but that produces the same error you'd see without the patch — no regression.
      originalLookup.call(dns, hostname, options, callback);
    }
  );
}

dns.lookup = patchedLookup;

const originalPromisesLookup = dns.promises.lookup;
dns.promises.lookup = function patchedPromisesLookup(hostname, options) {
  return new Promise((resolve, reject) => {
    patchedLookup(hostname, options || {}, (err, addressOrAll, family) => {
      if (err) return reject(err);
      if (Array.isArray(addressOrAll)) return resolve(addressOrAll);
      resolve({ address: addressOrAll, family });
    });
  });
};

console.log("[dns-patch] dns.lookup patched to use", FALLBACK_SERVERS.join(", "));
