// An answer for the caller: HTTP status + a code word the ERP and the login page know how to say in Russian.
export class ApiError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function mapTelegramError(error) {
  if (error instanceof ApiError) return error;
  if (error?.code === "PRIVACY") return new ApiError(403, "privacy");
  if (error?.code === "PEER_INVALID") return new ApiError(422, "peer_invalid");
  return new ApiError(502, "telegram_failed");
}
