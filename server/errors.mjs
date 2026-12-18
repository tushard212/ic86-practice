export class ServiceError extends Error {
  constructor(status, code, message, { retryAfterSeconds, cause, notSent = false, permanent = false } = {}) {
    super(message, { cause });
    this.name = "ServiceError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    // notSent: the request provably never reached the provider, so failover cannot duplicate it.
    this.notSent = notSent;
    // permanent: retrying the same input cannot succeed.
    this.permanent = permanent;
  }
}

export function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
}

export function nonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
}

export function ratio(value, name) {
  if (typeof value !== "number" || !(value > 0 && value <= 1)) {
    throw new TypeError(`${name} must be greater than 0 and at most 1`);
  }
}

export const retryAfterSeconds = milliseconds => Math.max(1, Math.ceil(milliseconds / 1000));

// Maps any error to a safe HTTP response. Internal details never leak to clients.
export function toHttpError(error) {
  if (error instanceof ServiceError && error.status >= 400 && error.status <= 599) {
    const headers = error.retryAfterSeconds ? { "Retry-After": String(error.retryAfterSeconds) } : {};
    return { status: error.status, headers, body: { error: { code: error.code, message: error.message } } };
  }
  return { status: 500, headers: {}, body: { error: { code: "INTERNAL", message: "Unexpected server error" } } };
}
