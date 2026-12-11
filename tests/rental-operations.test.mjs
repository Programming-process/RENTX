import assert from "node:assert/strict"
import crypto from "node:crypto"
import express from "express"
import { after, before, describe, it } from "node:test"
import { createMemoryAuthStore } from "../server/auth-store.mjs"
import {
  ensureBootstrapAdmin,
  hashSecret,
  registerAuthRoutes,
} from "../server/auth-routes.mjs"
import { registerBookingRoutes } from "../server/bookings.mjs"
import { createMemoryRentalStore } from "../server/rental-store.mjs"
import {
  qrCodeFor,
  registerRentalRoutes,
  runRentalReminders,
} from "../server/rental-routes.mjs"

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])
const today = "2026-11-20"
const equipment = [
  { id: "GEN-0162", name: "Генератор 150 кВА", status: "Бэлэн" },
  { id: "MIX-4993", name: "Бетон зуурагч", status: "Бэлэн" },
].map((item) => ({ ...item, qrCode: qrCodeFor(item.id) }))

let server
let baseUrl
let authStore
let rentalStore
const tokens = {}

const call = async (path, token, { method = "GET", body, raw, type } = {}) => {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== undefined) headers["Content-Type"] = "application/json"
  if (raw) headers["Content-Type"] = type
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  })
  const text = await response.text()
  return { status: response.status, data: text ? JSON.parse(text) : null }
}

const addUser = async (role, email) => {
  const { hash, salt } = await hashSecret("Password123")
  await authStore.createUser({
    id: crypto.randomUUID(),
    name: role,
    company: "Test",
    phone: "99112233",
    email,
    role,
    passwordHash: hash,
    passwordSalt: salt,
  })
  const login = await call("/api/auth/login", null, {
    method: "POST",
    body: { email, password: "Password123" },
  })
  assert.equal(login.status, 200)
  return login.data.session.token
}

const bookingBody = (overrides = {}) => ({
  equipmentId: "GEN-0162",
  startDate: "2026-11-20",
  endDate: "2026-11-27",
  startTime: "08:00",
  endTime: "18:00",
  rentalDays: 7,
  worksiteAddress: "Улаанбаатар",
  coordinates: { latitude: 47.9, longitude: 106.9 },
  ...overrides,
})

const uploadPhoto = async (token) => {
  const result = await call("/api/rental-photos", token, {
    method: "POST",
    raw: png,
    type: "image/png",
  })
  assert.equal(result.status, 201)
  return result.data.id
}

describe("Rental operations API", { concurrency: false }, () => {
  before(async () => {
    process.env.OTP_SECRET = "test-otp-secret-with-at-least-32-characters"
    authStore = createMemoryAuthStore()
    rentalStore = createMemoryRentalStore()
    const app = express()
    app.use(express.json())
    registerAuthRoutes(app, { store: authStore })
    registerBookingRoutes(app, { authStore, equipment, rentalStore })
    registerRentalRoutes(app, {
      store: rentalStore,
      authStore,
      equipment,
      now: () => new Date(`${today}T10:00:00Z`),
    })
    server = app.listen(0, "127.0.0.1")
    await new Promise((resolve) => server.once("listening", resolve))
    baseUrl = `http://127.0.0.1:${server.address().port}`

    await ensureBootstrapAdmin(authStore, {
      ADMIN_EMAIL: "admin@rentx.test",
      ADMIN_PASSWORD: "Password123",
    })
    const adminLogin = await call("/api/auth/login", null, {
      method: "POST",
      body: { email: "admin@rentx.test", password: "Password123" },
    })
    tokens.admin = adminLogin.data.session.token
    tokens.renter = await addUser("renter", "bat@rentx.test")
    tokens.otherRenter = await addUser("renter", "dorj@rentx.test")
  })

  after(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  it("bootstraps the administrator only once and validates its settings", async () => {
    assert.equal(
      await ensureBootstrapAdmin(authStore, {
        ADMIN_EMAIL: "admin@rentx.test",
        ADMIN_PASSWORD: "Password123",
      }),
      null,
    )
    assert.equal(await ensureBootstrapAdmin(authStore, {}), null)
    await assert.rejects(
      ensureBootstrapAdmin(authStore, {
        ADMIN_EMAIL: "bad",
        ADMIN_PASSWORD: "short",
      }),
    )
  })

  it("lets only an administrator create staff accounts (FR-08)", async () => {
    const staff = {
      name: "Сараа",
      phone: "88001122",
      email: "saraa@rentx.test",
      password: "Password123",
      role: "manager",
    }
    const asRenter = await call("/api/admin/users", tokens.renter, {
      method: "POST",
      body: staff,
    })
    assert.equal(asRenter.status, 403)

    const badRole = await call("/api/admin/users", tokens.admin, {
      method: "POST",
      body: { ...staff, role: "renter" },
    })
    assert.equal(badRole.status, 400)

    const created = await call("/api/admin/users", tokens.admin, {
      method: "POST",
      body: staff,
    })
    assert.equal(created.status, 201)
    assert.equal(created.data.user.role, "manager")
    assert.equal(created.data.user.passwordHash, undefined)

    const duplicate = await call("/api/admin/users", tokens.admin, {
      method: "POST",
      body: staff,
    })
    assert.equal(duplicate.status, 409)

    const fixer = await call("/api/admin/users", tokens.admin, {
      method: "POST",
      body: { ...staff, email: "tsogt@rentx.test", role: "fixer" },
    })
    assert.equal(fixer.status, 201)

    for (const [key, email] of [
      ["manager", "saraa@rentx.test"],
      ["fixer", "tsogt@rentx.test"],
    ]) {
      const login = await call("/api/auth/login", null, {
        method: "POST",
        body: { email, password: "Password123" },
      })
      tokens[key] = login.data.session.token
    }
  })

  it("registers equipment with a unique QR code (FR-11)", async () => {
    const created = await call("/api/admin/equipment", tokens.admin, {
      method: "POST",
      body: { id: "crn-0001", name: "Дэгээт кран", category: "Өргөх" },
    })
    assert.equal(created.status, 201)
    assert.equal(created.data.equipment.qrCode, "RENTX:CRN-0001")
    assert.ok(equipment.some((item) => item.id === "CRN-0001"))

    const duplicate = await call("/api/admin/equipment", tokens.admin, {
      method: "POST",
      body: { id: "CRN-0001", name: "Дэгээт кран", category: "Өргөх" },
    })
    assert.equal(duplicate.status, 409)

    const invalid = await call("/api/admin/equipment", tokens.admin, {
      method: "POST",
      body: { id: "!", name: "x" },
    })
    assert.equal(invalid.status, 400)

    const missingName = await call("/api/admin/equipment", tokens.admin, {
      method: "POST",
      body: { id: "CRN-0002" },
    })
    assert.equal(missingName.status, 400)

    const asManager = await call("/api/admin/equipment", tokens.manager, {
      method: "POST",
      body: { id: "CRN-0003", name: "Кран", category: "Өргөх" },
    })
    assert.equal(asManager.status, 403)
  })

  it("rejects overlapping bookings for the same equipment (TC-14, TC-15)", async () => {
    const first = await call("/api/bookings", tokens.renter, {
      method: "POST",
      body: bookingBody(),
    })
    assert.equal(first.status, 201)
    tokens.bookingId = first.data.booking.id
    assert.equal(first.data.booking.status, "requested")

    const overlap = await call("/api/bookings", tokens.otherRenter, {
      method: "POST",
      body: bookingBody({ startDate: "2026-11-25", endDate: "2026-11-30" }),
    })
    assert.equal(overlap.status, 409)

    const otherEquipment = await call("/api/bookings", tokens.otherRenter, {
      method: "POST",
      body: bookingBody({ equipmentId: "MIX-4993" }),
    })
    assert.equal(otherEquipment.status, 201)

    const racing = await Promise.all(
      [tokens.renter, tokens.otherRenter].map((token) =>
        call("/api/bookings", token, {
          method: "POST",
          body: bookingBody({ startDate: "2026-12-10", endDate: "2026-12-12" }),
        }),
      ),
    )
    assert.deepEqual(racing.map((result) => result.status).sort(), [201, 409])

    const availability = await call(
      "/api/equipment/GEN-0162/availability",
      tokens.renter,
    )
    assert.equal(availability.status, 200)
    assert.deepEqual(availability.data.booked[0], {
      startDate: "2026-11-20",
      endDate: "2026-11-27",
      status: "requested",
    })
    const missing = await call(
      "/api/equipment/NOPE/availability",
      tokens.renter,
    )
    assert.equal(missing.status, 404)

    const managerFeed = await call("/api/me/notifications", tokens.manager)
    assert.ok(
      managerFeed.data.items.some(
        (item) => item.title === "Шинэ захиалгын хүсэлт",
      ),
    )
  })

  it("lets managers approve or reject requested bookings (FR-14)", async () => {
    const list = await call(
      "/api/manage/bookings?status=requested",
      tokens.manager,
    )
    assert.equal(list.status, 200)
    assert.ok(list.data.items.length >= 1)

    const forbidden = await call(
      `/api/bookings/${tokens.bookingId}/decision`,
      tokens.renter,
      { method: "PATCH", body: { decision: "approved" } },
    )
    assert.equal(forbidden.status, 403)

    const invalid = await call(
      `/api/bookings/${tokens.bookingId}/decision`,
      tokens.manager,
      { method: "PATCH", body: { decision: "maybe" } },
    )
    assert.equal(invalid.status, 400)

    const notFound = await call(
      `/api/bookings/${crypto.randomUUID()}/decision`,
      tokens.manager,
      { method: "PATCH", body: { decision: "approved" } },
    )
    assert.equal(notFound.status, 404)

    const approved = await call(
      `/api/bookings/${tokens.bookingId}/decision`,
      tokens.manager,
      { method: "PATCH", body: { decision: "approved" } },
    )
    assert.equal(approved.status, 200)
    assert.equal(approved.data.booking.status, "approved")

    const again = await call(
      `/api/bookings/${tokens.bookingId}/decision`,
      tokens.manager,
      { method: "PATCH", body: { decision: "rejected" } },
    )
    assert.equal(again.status, 409)

    const renterFeed = await call("/api/me/notifications", tokens.renter)
    assert.equal(renterFeed.data.items[0].title, "Захиалга зөвшөөрөгдлөө")
  })

  it("checks equipment out only with a photo and checklist (FR-15, TC-16)", async () => {
    const scan = await call(
      `/api/scan/${encodeURIComponent("RENTX:GEN-0162")}`,
      tokens.fixer,
    )
    assert.equal(scan.status, 200)
    assert.equal(scan.data.booking.id, tokens.bookingId)
    assert.equal(
      (await call("/api/scan/RENTX%3ANOPE", tokens.fixer)).status,
      404,
    )
    assert.equal(
      (await call("/api/scan/RENTX%3AGEN-0162", tokens.renter)).status,
      403,
    )

    const badPhoto = await call("/api/rental-photos", tokens.fixer, {
      method: "POST",
      raw: Buffer.from("not an image"),
      type: "image/png",
    })
    assert.equal(badPhoto.status, 400)

    const noPhoto = await call(
      `/api/bookings/${tokens.bookingId}/check-out`,
      tokens.fixer,
      { method: "POST", body: { photoIds: [], checklist: { Тос: true } } },
    )
    assert.equal(noPhoto.status, 400)

    const photoId = await uploadPhoto(tokens.fixer)
    tokens.outPhoto = photoId
    const noChecklist = await call(
      `/api/bookings/${tokens.bookingId}/check-out`,
      tokens.fixer,
      { method: "POST", body: { photoIds: [photoId], checklist: {} } },
    )
    assert.equal(noChecklist.status, 400)

    const otherRenterPhoto = await uploadPhoto(tokens.otherRenter)
    const foreignPhoto = await call(
      `/api/rental-photos/${otherRenterPhoto}`,
      tokens.renter,
    )
    assert.equal(foreignPhoto.status, 404)

    const checkout = await call(
      `/api/bookings/${tokens.bookingId}/check-out`,
      tokens.fixer,
      {
        method: "POST",
        body: {
          photoIds: [photoId],
          checklist: { "Тос шалгасан": true, "Кабель бүтэн": true },
          note: "Бүрэн бүтэн",
        },
      },
    )
    assert.equal(checkout.status, 201)
    assert.equal(checkout.data.booking.status, "checked_out")
    assert.equal(
      equipment.find((item) => item.id === "GEN-0162").status,
      "Түрээстэй",
    )

    const twice = await call(
      `/api/bookings/${tokens.bookingId}/check-out`,
      tokens.fixer,
      {
        method: "POST",
        body: { photoIds: [photoId], checklist: { ok: true } },
      },
    )
    assert.equal(twice.status, 409)

    const image = await fetch(`${baseUrl}/api/rental-photos/${photoId}`, {
      headers: { Authorization: `Bearer ${tokens.manager}` },
    })
    assert.equal(image.status, 200)
    assert.equal(image.headers.get("content-type"), "image/png")
  })

  it("lets the renter report an issue during the rental (FR-18, TC-19)", async () => {
    const notOwner = await call(
      `/api/bookings/${tokens.bookingId}/issues`,
      tokens.otherRenter,
      { method: "POST", body: { category: "Эвдрэл", description: "Асахгүй" } },
    )
    assert.equal(notOwner.status, 404)

    const missingText = await call(
      `/api/bookings/${tokens.bookingId}/issues`,
      tokens.renter,
      { method: "POST", body: { category: "Эвдрэл" } },
    )
    assert.equal(missingText.status, 400)

    const photoId = await uploadPhoto(tokens.renter)
    const report = await call(
      `/api/bookings/${tokens.bookingId}/issues`,
      tokens.renter,
      {
        method: "POST",
        body: {
          category: "Эвдрэл",
          description: "Асахгүй байна",
          photoIds: [photoId],
        },
      },
    )
    assert.equal(report.status, 201)
    assert.equal(report.data.issue.status, "open")

    const fixerFeed = await call("/api/me/notifications", tokens.fixer)
    assert.ok(
      fixerFeed.data.items.some(
        (item) => item.title === "Талбайгаас асуудал мэдэгдлээ",
      ),
    )

    const issues = await call("/api/issues", tokens.fixer)
    assert.equal(issues.data.items.length, 1)
    const updated = await call(
      `/api/issues/${report.data.issue.id}`,
      tokens.fixer,
      {
        method: "PATCH",
        body: { status: "resolved" },
      },
    )
    assert.equal(updated.data.issue.status, "resolved")
    assert.equal(
      (
        await call(`/api/issues/${crypto.randomUUID()}`, tokens.fixer, {
          method: "PATCH",
          body: { status: "resolved" },
        })
      ).status,
      404,
    )
    assert.equal(
      (
        await call(`/api/issues/${report.data.issue.id}`, tokens.fixer, {
          method: "PATCH",
          body: { status: "closed" },
        })
      ).status,
      400,
    )
    assert.equal((await call("/api/issues", tokens.renter)).status, 403)
  })

  it("marks overdue rentals and sends due reminders (FR-17, TC-18)", async () => {
    const dueTomorrow = await runRentalReminders(
      rentalStore,
      equipment,
      new Date("2026-11-26T09:00:00Z"),
    )
    assert.deepEqual(dueTomorrow, { reminded: 1, overdue: 0 })
    const repeated = await runRentalReminders(
      rentalStore,
      equipment,
      new Date("2026-11-26T10:00:00Z"),
    )
    assert.deepEqual(repeated, { reminded: 0, overdue: 0 })

    const late = await runRentalReminders(
      rentalStore,
      equipment,
      new Date("2026-11-29T09:00:00Z"),
    )
    assert.deepEqual(late, { reminded: 0, overdue: 1 })
    const own = await call("/api/bookings", tokens.renter)
    assert.equal(
      own.data.items.find((item) => item.id === tokens.bookingId).status,
      "overdue",
    )
    const feed = await call("/api/me/notifications", tokens.renter)
    assert.equal(feed.data.items[0].title, "Түрээсийн хугацаа хэтэрлээ")
  })

  it("checks in with damage, opens a maintenance task and releases it (FR-16, FR-19, TC-17)", async () => {
    const photoId = await uploadPhoto(tokens.fixer)
    const checkin = await call(
      `/api/bookings/${tokens.bookingId}/check-in`,
      tokens.fixer,
      {
        method: "POST",
        body: {
          photoIds: [photoId],
          checklist: { "Тос шалгасан": true, "Кабель бүтэн": false },
          damageNote: "Кабель гэмтсэн",
        },
      },
    )
    assert.equal(checkin.status, 201)
    assert.equal(checkin.data.booking.status, "completed")
    assert.equal(checkin.data.maintenanceTask.status, "open")
    assert.equal(checkin.data.overdueDays, 0)
    assert.equal(
      equipment.find((item) => item.id === "GEN-0162").status,
      "Засварт",
    )

    const events = await call(
      `/api/bookings/${tokens.bookingId}/check-events`,
      tokens.renter,
    )
    assert.equal(events.status, 200)
    assert.deepEqual(events.data.checkOut.photoUrls, [
      `/api/rental-photos/${tokens.outPhoto}`,
    ])
    assert.equal(events.data.checkIn.damage, true)
    assert.equal(
      (
        await call(
          `/api/bookings/${tokens.bookingId}/check-events`,
          tokens.otherRenter,
        )
      ).status,
      404,
    )

    const tasks = await call("/api/maintenance-tasks", tokens.fixer)
    const taskId = tasks.data.items[0].id
    const done = await call(`/api/maintenance-tasks/${taskId}`, tokens.fixer, {
      method: "PATCH",
      body: { status: "done" },
    })
    assert.equal(done.status, 200)
    assert.equal(done.data.task.status, "done")
    assert.ok(done.data.task.assigneeId)
    assert.equal(
      equipment.find((item) => item.id === "GEN-0162").status,
      "Бэлэн",
    )
    assert.equal(
      (
        await call(
          `/api/maintenance-tasks/${crypto.randomUUID()}`,
          tokens.fixer,
          {
            method: "PATCH",
            body: { status: "done" },
          },
        )
      ).status,
      404,
    )
    assert.equal(
      (
        await call(`/api/maintenance-tasks/${taskId}`, tokens.fixer, {
          method: "PATCH",
          body: { status: "lost" },
        })
      ).status,
      400,
    )

    const secondCheckin = await call(
      `/api/bookings/${tokens.bookingId}/check-in`,
      tokens.fixer,
      {
        method: "POST",
        body: { photoIds: [photoId], checklist: { ok: true } },
      },
    )
    assert.equal(secondCheckin.status, 409)
  })

  it("removes expired sessions", async () => {
    await authStore.createSession(
      "expired-hash",
      "someone",
      new Date(Date.now() - 1000),
    )
    assert.ok((await authStore.deleteExpiredSessions()) >= 1)
  })

  it("returns 503 when no rental store is configured", async () => {
    const app = express()
    app.use(express.json())
    registerRentalRoutes(app, { store: null, authStore, equipment })
    const offline = app.listen(0, "127.0.0.1")
    await new Promise((resolve) => offline.once("listening", resolve))
    const response = await fetch(
      `http://127.0.0.1:${offline.address().port}/api/issues`,
      { headers: { Authorization: `Bearer ${tokens.fixer}` } },
    )
    assert.equal(response.status, 503)
    await new Promise((resolve) => offline.close(resolve))
  })
})
