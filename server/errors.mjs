// Application errors and the single place that turns them into responses.
// Only messages written for users leave the server; details go to the log.

export class AppError extends Error {
  constructor(message, status = 500) {
    super(message)
    this.name = new.target.name
    this.status = status
  }
}

export class ValidationError extends AppError {
  constructor(message) {
    super(message, 400)
  }
}

export class NotFoundError extends AppError {
  constructor(message) {
    super(message, 404)
  }
}

export class DatabaseError extends AppError {
  constructor(message) {
    super(message, 503)
  }
}

const connectionCodes = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
]

// PostgreSQL uses 08xxx for connection failures and 57Pxx for shutdowns.
const isUnavailable = (error) =>
  error instanceof DatabaseError ||
  connectionCodes.includes(error.code) ||
  /^(08|57P)/.test(error.code ?? "")

const describe = (error) => {
  if (isUnavailable(error)) {
    return [
      503,
      "Үйлчилгээ түр боломжгүй байна. Хэсэг хугацааны дараа дахин оролдоно уу.",
    ]
  }
  if (error instanceof AppError && error.status < 500) {
    return [error.status, error.message]
  }
  // Errors raised by Express body parsers carry only a status.
  if (error.status === 413) {
    return [413, "Зургийн хэмжээ 5 МБ-аас хэтэрч болохгүй."]
  }
  if (error.status === 400) return [400, "Хүсэлтийн өгөгдөл буруу байна."]
  return [500, "Серверийн алдаа гарлаа."]
}

export const apiNotFoundHandler = (req, res, next) =>
  next(new NotFoundError("Хүссэн хаяг олдсонгүй."))

export const createErrorHandler = (logger) => (error, req, res, next) => {
  const [status, message] = describe(error)
  logger[status >= 500 ? "error" : "warn"]("API request failed", {
    method: req.method,
    // originalUrl without the query string, which may hold personal data.
    path: req.originalUrl.split("?")[0],
    status,
    error: error.stack ?? String(error),
  })
  if (res.headersSent) return next(error)
  return res.status(status).json({ message })
}
