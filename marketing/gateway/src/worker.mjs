const MAX_BODY_BYTES = 8 * 1024;
const SIGNATURE_VERSION = "v1";

const ROUTES = new Map([
  ["/api/public-audit/quota", { method: "GET", allow: "GET, OPTIONS" }],
  ["/api/public-audit", { method: "POST", allow: "POST, OPTIONS" }],
]);

const GATEWAY_HEADERS = [
  "x-flowpoint-gateway-version",
  "x-flowpoint-gateway-timestamp",
  "x-flowpoint-gateway-nonce",
  "x-flowpoint-gateway-client-ip",
  "x-flowpoint-gateway-signature",
];

function corsHeaders(origin, allowedMethods = "GET, POST, OPTIONS") {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": allowedMethods,
    "Access-Control-Allow-Headers": "Accept, Content-Type",
    "Access-Control-Max-Age": "600",
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
}

function jsonResponse(status, code, origin, allowedMethods) {
  return new Response(JSON.stringify({ code }), {
    status,
    headers: {
      ...corsHeaders(origin, allowedMethods),
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function toHex(bytes) {
  return Array.from(new Uint8Array(bytes), (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
}

export function canonicalGatewayMessage({
  method,
  path,
  timestamp,
  nonce,
  clientIp,
  origin,
  bodyDigest,
}) {
  return [
    "flowpoint-public-audit-gateway",
    SIGNATURE_VERSION,
    method,
    path,
    timestamp,
    nonce,
    clientIp,
    origin,
    bodyDigest,
  ].join("\n");
}

async function signMessage(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

function randomNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

function validClientIp(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    value === value.trim() &&
    !value.includes(",") &&
    !/[\r\n]/.test(value)
  );
}

function validBackendOrigin(value) {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.endsWith(".onrender.com") &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.pathname === "/" &&
      parsed.search === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

function validPublicOrigin(value) {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.origin === value &&
      parsed.pathname === "/" &&
      parsed.search === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

async function readBoundedBody(stream, maxBytes) {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks = [];
  let byteLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function getAllowedResponseHeaders(upstream) {
  const headers = new Headers();
  for (const name of [
    "content-type",
    "set-cookie",
    "retry-after",
    "ratelimit",
    "ratelimit-policy",
  ]) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

export function createGatewayHandler({
  fetchImpl = fetch,
  now = Date.now,
  nonce = randomNonce,
} = {}) {
  return async function handleGatewayRequest(request, env) {
    const url = new URL(request.url);
    const route = ROUTES.get(url.pathname);
    const requestOrigin = request.headers.get("origin") ?? "";
    const publicOrigin = env?.PUBLIC_SITE_ORIGIN;
    const originConfigured = validPublicOrigin(publicOrigin);

    if (!route || url.search !== "" || url.hash !== "") {
      return jsonResponse(
        404,
        "NOT_FOUND",
        originConfigured && requestOrigin === publicOrigin ? requestOrigin : "",
      );
    }

    if (!originConfigured || requestOrigin !== publicOrigin) {
      return jsonResponse(403, "ORIGIN_FORBIDDEN", "");
    }

    if (request.method === "OPTIONS") {
      const requestedMethod = request.headers.get("access-control-request-method") ?? "";
      const requestedHeaders = (
        request.headers.get("access-control-request-headers") ?? ""
      )
        .split(",")
        .map((header) => header.trim().toLowerCase())
        .filter(Boolean);
      if (
        !route.allow.split(", ").includes(requestedMethod) ||
        requestedHeaders.some((header) => !["accept", "content-type"].includes(header))
      ) {
        return jsonResponse(
          403,
          "PREFLIGHT_FORBIDDEN",
          requestOrigin,
          route.allow,
        );
      }
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders(requestOrigin, route.allow),
          Allow: route.allow,
        },
      });
    }

    if (request.method !== route.method) {
      return new Response(null, {
        status: 405,
        headers: {
          ...corsHeaders(requestOrigin, route.allow),
          Allow: route.allow,
        },
      });
    }

    const secret = env?.PUBLIC_AUDIT_GATEWAY_SECRET;
    const backendOrigin = env?.BACKEND_ORIGIN;
    if (
      typeof secret !== "string" ||
      secret.length < 32 ||
      !validBackendOrigin(backendOrigin)
    ) {
      return jsonResponse(503, "GATEWAY_UNAVAILABLE", requestOrigin, route.allow);
    }

    // On a normal Cloudflare ingress, Cloudflare replaces this header with the
    // connecting visitor's address before the Worker runs. Other caller IP
    // headers are deliberately ignored and never forwarded to Render.
    const clientIp = request.headers.get("cf-connecting-ip");
    if (!validClientIp(clientIp)) {
      return jsonResponse(503, "CLIENT_IP_UNAVAILABLE", requestOrigin, route.allow);
    }

    let body = new Uint8Array();
    if (route.method === "POST") {
      const contentType = request.headers.get("content-type") ?? "";
      if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
        return jsonResponse(415, "JSON_REQUIRED", requestOrigin, route.allow);
      }
      const boundedBody = await readBoundedBody(request.body, MAX_BODY_BYTES);
      if (!boundedBody || boundedBody.byteLength === 0) {
        return jsonResponse(413, "REQUEST_BODY_INVALID", requestOrigin, route.allow);
      }
      body = boundedBody;
    }

    const bodyDigest = toHex(await crypto.subtle.digest("SHA-256", body));
    const timestamp = String(now());
    const requestNonce = nonce();
    const message = canonicalGatewayMessage({
      method: route.method,
      path: url.pathname,
      timestamp,
      nonce: requestNonce,
      clientIp,
      origin: requestOrigin,
      bodyDigest,
    });
    const signature = await signMessage(secret, message);

    const headers = new Headers();
    for (const name of ["accept", "content-type", "cookie", "origin"]) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    for (const name of GATEWAY_HEADERS) headers.delete(name);
    headers.set("x-flowpoint-gateway-version", SIGNATURE_VERSION);
    headers.set("x-flowpoint-gateway-timestamp", timestamp);
    headers.set("x-flowpoint-gateway-nonce", requestNonce);
    headers.set("x-flowpoint-gateway-client-ip", clientIp);
    headers.set("x-flowpoint-gateway-signature", signature);

    const upstreamUrl = new URL(url.pathname, backendOrigin);
    let upstream;
    try {
      upstream = await fetchImpl(
        new Request(upstreamUrl, {
          method: route.method,
          headers,
          body: route.method === "POST" ? body : undefined,
          redirect: "manual",
        }),
      );
    } catch {
      return jsonResponse(502, "AUDIT_BACKEND_UNAVAILABLE", requestOrigin, route.allow);
    }

    const responseHeaders = getAllowedResponseHeaders(upstream);
    for (const [name, value] of Object.entries(corsHeaders(requestOrigin, route.allow))) {
      responseHeaders.set(name, value);
    }
    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  };
}

const handleGatewayRequest = createGatewayHandler();

export default {
  fetch: handleGatewayRequest,
};
