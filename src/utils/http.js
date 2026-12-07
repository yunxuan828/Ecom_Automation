async function httpJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });

  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch (error) {
    body = text;
  }

  if (!response.ok) {
    const serializedBody = typeof body === "string" ? body : JSON.stringify(body);
    const error = new Error(`HTTP ${response.status} ${response.statusText}: ${serializedBody}`);
    error.status = response.status;
    error.body = body;
    throw error;
  }
  return body;
}

async function httpBuffer(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const error = new Error(`HTTP ${response.status} ${response.statusText} downloading binary`);
    error.status = response.status;
    throw error;
  }
  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

module.exports = {
  httpJson,
  httpBuffer
};
