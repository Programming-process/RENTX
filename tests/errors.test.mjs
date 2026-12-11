import assert from "node:assert/strict"
import { once } from "node:events"
import express from "express"
import { after, before, describe, it } from "node:test"
import {
  AppError,
  DatabaseError,
  NotFoundError,
  ValidationError,
  apiNotFoundHandler,
  createErrorHandler,
} from "../server/errors.mjs"

const logged = []
const logger = {
  error: (message, details) => logged.push({ level: "error", message, details }),
  warn: (message, details) => logged.push({ level: "warn", message, details }),
}

let server
let baseUrl

const get = async (path, options) => {
  const response = await fetch(`${baseUrl}${path}`, options)
  return { status: response.status, data: await response.json() }
}

before(async () => {
  const app = express()
  app.use(express.json())
  const fail = (path, error) =>
    app.get(path, (req, res, next) => next(error))
  fail("/api/invalid", new ValidationError("Огноо буруу байна."))
  fail("/api/missing", new NotFoundError("Төхөөрөмж олдсонгүй"))
  fail("/api/database", new DatabaseError("connect failed for user admin"))
  fail(
    "/api/connection",
    Object.assign(new Error("ECONNREFUSED 10.0.0.1"), { code: "ECONNREFUSED" }),
  )
  fail("/api/crash", new Error("secret internal detail"))
  app.post("/api/echo", (req, res) => res.json(req.body))
  app.use("/api", apiNotFoundHandler)
  app.use(createErrorHandler(logger))
  server = app.listen(0, "127.0.0.1")
  await once(server, "listening")
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(() => server.close())

describe("central error handling", () => {
  it("keeps the message of errors meant for the user", async () => {
    assert.deepEqual(await get("/api/invalid"), {
      status: 400,
      data: { message: "Огноо буруу байна." },
    })
    assert.deepEqual(await get("/api/missing"), {
      status: 404,
      data: { message: "Төхөөрөмж олдсонгүй" },
    })
    assert.ok(new ValidationError("x") instanceof AppError)
  })

  it("hides database and connection details behind a 503", async () => {
    for (const path of ["/api/database", "/api/connection"]) {
      const { status, data } = await get(path)
      assert.equal(status, 503)
      assert.equal(
        data.message,
        "Үйлчилгээ түр боломжгүй байна. Хэсэг хугацааны дараа дахин оролдоно уу.",
      )
    }
  })

  it("hides unexpected errors and logs them with the request", async () => {
    logged.length = 0
    assert.deepEqual(await get("/api/crash"), {
      status: 500,
      data: { message: "Серверийн алдаа гарлаа." },
    })
    assert.equal(logged.length, 1)
    assert.equal(logged[0].level, "error")
    assert.equal(logged[0].details.path, "/api/crash")
    assert.match(logged[0].details.error, /secret internal detail/)
  })

  it("answers a malformed body with 400 and only warns", async () => {
    logged.length = 0
    const { status, data } = await get("/api/echo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    })
    assert.equal(status, 400)
    assert.equal(data.message, "Хүсэлтийн өгөгдөл буруу байна.")
    assert.equal(logged[0].level, "warn")
  })

  it("answers unknown API paths with JSON instead of an HTML page", async () => {
    assert.deepEqual(await get("/api/no-such-route"), {
      status: 404,
      data: { message: "Хүссэн хаяг олдсонгүй." },
    })
  })
})
