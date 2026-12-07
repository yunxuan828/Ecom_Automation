const { httpJson } = require("./utils/http");

function normalizeOneDrivePath(inputPath) {
  if (!inputPath.startsWith("/")) {
    return `/${inputPath}`;
  }
  return inputPath;
}

const ONEDRIVE_REAUTH_DOC = "docs/onedrive-reauth.md";
const OAUTH_ERROR_DESCRIPTION_MAX_LENGTH = 200;

function normalizeOAuthErrorDetails(payload, fallbackCode = "token_refresh_failed") {
  const code = String((payload && payload.error) || fallbackCode).trim() || fallbackCode;
  const description = String((payload && payload.error_description) || "")
    .trim()
    .slice(0, OAUTH_ERROR_DESCRIPTION_MAX_LENGTH);
  return { code, description };
}

function redactOAuthErrorDetails(details, secrets) {
  let description = String(details.description || "");
  for (const secret of secrets || []) {
    const normalizedSecret = String(secret || "");
    if (normalizedSecret) {
      description = description.split(normalizedSecret).join("[redacted]");
    }
  }
  return {
    code: details.code,
    description: description.slice(0, OAUTH_ERROR_DESCRIPTION_MAX_LENGTH)
  };
}

function formatOAuthError(details) {
  const description = details.description ? `: ${details.description}` : "";
  return `${details.code}${description}`;
}

function createRefreshError(details, { includeReauthDoc = false } = {}) {
  const suffix = includeReauthDoc ? ` Reauthorize using ${ONEDRIVE_REAUTH_DOC}.` : "";
  const error = new Error(`Failed to refresh OneDrive token (${formatOAuthError(details)}).${suffix}`);
  error.oneDriveRefreshError = details;
  return error;
}

function createOneDriveClient(config, logger, tokenStore) {
  let cachedToken = config.accessToken || "";
  let tokenExpiresAt = 0;
  let refreshPromise = null;

  async function callTokenStore(method, args, operation) {
    if (!tokenStore || typeof tokenStore[method] !== "function") {
      return;
    }
    try {
      await tokenStore[method](...args);
    } catch (error) {
      logger.error("Failed to persist OneDrive token state", {
        operation,
        error: String(error.message || error)
      });
    }
  }

  async function requestAccessToken(refreshToken) {
    const tokenUrl = `https://login.microsoftonline.com/${config.tenantId}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
      scope: "offline_access https://graph.microsoft.com/.default"
    }).toString();

    let response;
    try {
      response = await fetch(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body
      });
    } catch (error) {
      const details = {
        code: String(error.code || "token_request_failed"),
        description: String(error.message || error).slice(0, OAUTH_ERROR_DESCRIPTION_MAX_LENGTH)
      };
      throw createRefreshError(details);
    }

    let json;
    try {
      json = await response.json();
    } catch {
      const details = {
        code: `http_${response.status || "unknown"}`,
        description: "Microsoft token endpoint returned a non-JSON response"
      };
      throw createRefreshError(details);
    }

    if (!response.ok) {
      throw createRefreshError(
        redactOAuthErrorDetails(
          normalizeOAuthErrorDetails(json, `http_${response.status || "unknown"}`),
          [refreshToken, config.clientSecret]
        )
      );
    }
    if (!json || !json.access_token) {
      throw createRefreshError({
        code: "invalid_token_response",
        description: "Microsoft token response did not include access_token"
      });
    }
    return json;
  }

  async function applySuccessfulRefresh(json, currentRefreshToken, fallbackToken) {
    cachedToken = json.access_token;
    tokenExpiresAt = Date.now() + Number(json.expires_in || 3600) * 1000;

    if (tokenStore) {
      if (fallbackToken) {
        await callTokenStore(
          "saveRefreshToken",
          [fallbackToken],
          "save environment self-heal token"
        );
      }
      const rotatedRefreshToken =
        typeof json.refresh_token === "string" ? json.refresh_token.trim() : "";
      if (rotatedRefreshToken && rotatedRefreshToken !== currentRefreshToken) {
        await callTokenStore(
          "saveRefreshToken",
          [rotatedRefreshToken],
          "save rotated refresh token"
        );
      }
      await callTokenStore("recordRefreshSuccess", [], "record refresh success");
    }

    return cachedToken;
  }

  async function refreshAccessToken() {
    const envRefreshToken = String(config.refreshToken || "").trim();
    const storedRefreshToken =
      tokenStore && typeof tokenStore.getRefreshToken === "function"
        ? String((await tokenStore.getRefreshToken()) || "").trim()
        : "";
    const refreshToken = storedRefreshToken || envRefreshToken;

    if (config.accessToken && !refreshToken) {
      cachedToken = config.accessToken;
      tokenExpiresAt = Date.now() + 10 * 60_000;
      return cachedToken;
    }

    if (!config.clientId || !config.clientSecret || !refreshToken) {
      throw new Error(
        "OneDrive auth missing. Set ONEDRIVE_ACCESS_TOKEN or ONEDRIVE_CLIENT_ID/SECRET + ONEDRIVE_REFRESH_TOKEN."
      );
    }

    try {
      const json = await requestAccessToken(refreshToken);
      return applySuccessfulRefresh(json, refreshToken);
    } catch (primaryError) {
      const primaryDetails = primaryError.oneDriveRefreshError || {
        code: "token_refresh_failed",
        description: String(primaryError.message || primaryError).slice(
          0,
          OAUTH_ERROR_DESCRIPTION_MAX_LENGTH
        )
      };
      const canSelfHeal =
        Boolean(tokenStore) &&
        Boolean(storedRefreshToken) &&
        primaryDetails.code === "invalid_grant" &&
        Boolean(envRefreshToken) &&
        envRefreshToken !== storedRefreshToken;

      if (canSelfHeal) {
        try {
          const json = await requestAccessToken(envRefreshToken);
          return applySuccessfulRefresh(json, envRefreshToken, envRefreshToken);
        } catch (fallbackError) {
          const fallbackDetails = fallbackError.oneDriveRefreshError || {
            code: "token_refresh_failed",
            description: String(fallbackError.message || fallbackError).slice(
              0,
              OAUTH_ERROR_DESCRIPTION_MAX_LENGTH
            )
          };
          await callTokenStore(
            "recordRefreshError",
            [fallbackDetails],
            "record refresh error"
          );
          const error = new Error(
            `Failed to refresh OneDrive token with both stored and environment tokens ` +
              `(stored: ${formatOAuthError(primaryDetails)}; ` +
              `environment: ${formatOAuthError(fallbackDetails)}). ` +
              `Reauthorize using ${ONEDRIVE_REAUTH_DOC}.`
          );
          error.oneDriveRefreshError = fallbackDetails;
          throw error;
        }
      }

      await callTokenStore("recordRefreshError", [primaryDetails], "record refresh error");
      if (primaryDetails.code === "invalid_grant" && tokenStore) {
        throw createRefreshError(primaryDetails, { includeReauthDoc: true });
      }
      throw primaryError;
    }
  }

  async function getAccessToken() {
    if (cachedToken && Date.now() < tokenExpiresAt - 60_000) {
      return cachedToken;
    }
    if (!refreshPromise) {
      refreshPromise = refreshAccessToken().finally(() => {
        refreshPromise = null;
      });
    }
    return refreshPromise;
  }

  function graphPathForUploadSession(oneDrivePath) {
    const normalized = normalizeOneDrivePath(oneDrivePath);
    if (config.driveId) {
      return `/drives/${config.driveId}/root:${normalized}:/createUploadSession`;
    }
    return `/me/drive/root:${normalized}:/createUploadSession`;
  }

  async function createUploadSession(oneDrivePath) {
    const token = await getAccessToken();
    const endpoint = `https://graph.microsoft.com/v1.0${graphPathForUploadSession(oneDrivePath)}`;
    return httpJson(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        item: {
          "@microsoft.graph.conflictBehavior": config.conflictBehavior || "replace"
        }
      })
    });
  }

  async function uploadFile({ path, contentType, content }) {
    if (!Buffer.isBuffer(content)) {
      throw new Error("uploadFile content must be a Buffer");
    }

    const session = await createUploadSession(path);
    const uploadUrl = session.uploadUrl;
    if (!uploadUrl) {
      throw new Error(`OneDrive upload session did not return uploadUrl for ${path}`);
    }

    const start = 0;
    const end = content.length - 1;
    const response = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Length": String(content.length),
        "Content-Range": `bytes ${start}-${end}/${content.length}`,
        "Content-Type": contentType || "application/octet-stream"
      },
      body: content
    });

    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : {};
    } catch (error) {
      body = { raw: text };
    }

    if (!response.ok && response.status !== 201 && response.status !== 202) {
      throw new Error(`OneDrive upload failed (${response.status}): ${JSON.stringify(body)}`);
    }

    if (response.status === 202) {
      logger.warn("OneDrive upload returned 202 (partial). Worker uses one-shot upload only.", {
        path
      });
    }
    return body;
  }

  return {
    uploadFile
  };
}

module.exports = {
  createOneDriveClient
};
