import crypto from "node:crypto"
import express from "express"
import { requireAuthenticatedUser, requireRole } from "./auth-middleware.mjs"
import { equipmentStatus, makeNotification } from "./rental-store.mjs"

const maxPhotoBytes = 5 * 1024 * 1024
const maxPhotosPerEvent = 6
const photoBodyParser = express.raw({
  type: ["image/jpeg", "image/png", "image/webp"],
  limit: maxPhotoBytes,
})
const hasImageSignature = (data, mimeType) => {
  if (!Buffer.isBuffer(data) || data.length === 0) return false
  if (mimeType === "image/jpeg") {
    return data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
  }
  if (mimeType === "image/png") {
    return data
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  }
  return (
    mimeType === "image/webp" &&
    data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WEBP"
  )
}

export const qrCodeFor = (equipmentId) => `RENTX:${equipmentId}`

const staff = ["admin", "manager", "fixer"]
const managers = ["admin", "manager"]
const isStaff = (user) => staff.includes(user?.role)

const asyncRoute = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next)
const badRequest = (res, message) => res.status(400).json({ message })
const today = (now = new Date()) => now.toISOString().slice(0, 10)
const addDays = (date, days) => {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}
const daysBetween = (from, to) =>
  Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      86_400_000,
  )
const cleanText = (value, max) =>
  typeof value === "string" && value.trim().length <= max ? value.trim() : null

const validateChecklist = (checklist) => {
  if (!checklist || typeof checklist !== "object" || Array.isArray(checklist)) {
    return null
  }
  const entries = Object.entries(checklist)
  if (
    entries.length === 0 ||
    entries.length > 30 ||
    entries.some(
      ([key, value]) =>
        typeof value !== "boolean" || key.length === 0 || key.length > 80,
    )
  ) {
    return null
  }
  return Object.fromEntries(entries)
}

/**
 * Sends due-tomorrow reminders and marks rentals past their end date as
 * overdue (FR-17). Safe to call repeatedly: each booking is reminded once
 * and changes to "overdue" only once.
 */
export const runRentalReminders = async (
  store,
  equipment,
  now = new Date(),
) => {
  const currentDay = today(now)
  const tomorrow = addDays(currentDay, 1)
  const active = await store.listBookings({ status: "checked_out" })
  const nameOf = (id) => equipment.find((item) => item.id === id)?.name ?? id
  let reminded = 0
  let overdue = 0

  for (const booking of active) {
    if (booking.endDate < currentDay) {
      const updated = await store.updateBookingStatus(
        booking.id,
        ["checked_out"],
        { status: "overdue" },
      )
      if (!updated) continue
      overdue += 1
      const meta = `${nameOf(booking.equipmentId)} · ${booking.endDate}`
      await store.addNotification(
        makeNotification({
          userId: booking.userId,
          title: "Түрээсийн хугацаа хэтэрлээ",
          meta,
          type: "warning",
        }),
      )
      await store.addNotification(
        makeNotification({
          role: "manager",
          title: "Хугацаа хэтэрсэн түрээс",
          meta,
          type: "warning",
        }),
      )
    } else if (booking.endDate === tomorrow && !booking.dueReminderSent) {
      const updated = await store.updateBookingStatus(
        booking.id,
        ["checked_out"],
        { dueReminderSent: true },
      )
      if (!updated) continue
      reminded += 1
      const meta = `${nameOf(booking.equipmentId)} · ${booking.endDate}`
      await store.addNotification(
        makeNotification({
          userId: booking.userId,
          title: "Түрээсийн хугацаа маргааш дуусна",
          meta,
          type: "calendar",
        }),
      )
      await store.addNotification(
        makeNotification({
          role: "manager",
          title: "Маргааш буцаах түрээс",
          meta,
          type: "calendar",
        }),
      )
    }
  }
  return { reminded, overdue }
}

export const registerRentalRoutes = (
  app,
  { store, authStore, equipment, now = () => new Date() },
) => {
  const requireUser = requireAuthenticatedUser(authStore)
  const requireStore = (req, res, next) =>
    store
      ? next()
      : res
          .status(503)
          .json({ message: "Түрээсийн сан тохируулагдаагүй байна." })
  const guard = (...roles) =>
    roles.length
      ? [requireStore, requireUser, requireRole(...roles)]
      : [requireStore, requireUser]

  const findEquipment = (id) => equipment.find((item) => item.id === id)
  const setEquipmentStatus = async (id, status) => {
    const item = findEquipment(id)
    if (item) item.status = status
    await store.setEquipmentStatus(id, status)
  }
  const loadBooking = async (req, res) => {
    const booking = await store.getBooking(req.params.id)
    if (!booking) {
      res.status(404).json({ message: "Захиалга олдсонгүй." })
      return null
    }
    return booking
  }
  const validatePhotoIds = async (photoIds, { required, user }) => {
    if (photoIds === undefined && !required) return []
    if (
      !Array.isArray(photoIds) ||
      photoIds.length > maxPhotosPerEvent ||
      (required && photoIds.length === 0) ||
      photoIds.some((id) => typeof id !== "string")
    ) {
      return null
    }
    for (const id of photoIds) {
      const photo = await store.getPhoto(id)
      if (!photo || (!isStaff(user) && photo.uploadedBy !== user.id)) {
        return null
      }
    }
    return [...new Set(photoIds)]
  }

  // FR-11: register equipment with a unique QR code.
  app.post(
    "/api/admin/equipment",
    ...guard("admin"),
    asyncRoute(async (req, res) => {
      const id =
        typeof req.body?.id === "string" ? req.body.id.trim().toUpperCase() : ""
      const name = cleanText(req.body?.name, 120)
      const category = cleanText(req.body?.category, 120)
      const model = cleanText(req.body?.model ?? "", 120)
      const location = cleanText(req.body?.location ?? "", 200)
      if (!/^[A-Z0-9][A-Z0-9-]{2,31}$/.test(id)) {
        return badRequest(
          res,
          "Төхөөрөмжийн код 3-32 тэмдэгт, латин үсэг, тоо, зураастай байна.",
        )
      }
      if (!name || !category || model === null || location === null) {
        return badRequest(res, "Нэр, ангиллыг зөв оруулна уу.")
      }
      if (findEquipment(id)) {
        return res
          .status(409)
          .json({ message: "Энэ кодтой төхөөрөмж бүртгэлтэй." })
      }

      const item = {
        id,
        name,
        category,
        model,
        location,
        qrCode: qrCodeFor(id),
        status: equipmentStatus.available,
      }
      if ((await store.saveEquipment(item)) === false) {
        return res
          .status(409)
          .json({ message: "Энэ кодтой төхөөрөмж бүртгэлтэй." })
      }
      equipment.push({
        ...item,
        meta: id,
        assignee: "",
        tenant: "",
        due: "",
        telemetry: { vibration: null, temperature: null, rpm: null },
        live: false,
      })
      return res.status(201).json({ equipment: item })
    }),
  )

  // FR-12: booked ranges for the booking calendar.
  app.get(
    "/api/equipment/:id/availability",
    ...guard(),
    asyncRoute(async (req, res) => {
      if (!findEquipment(req.params.id)) {
        return res.status(404).json({ message: "Төхөөрөмж олдсонгүй" })
      }
      const bookings = await store.listEquipmentBookings(req.params.id)
      return res.json({
        equipmentId: req.params.id,
        status: findEquipment(req.params.id).status,
        booked: bookings.map(({ startDate, endDate, status }) => ({
          startDate,
          endDate,
          status,
        })),
      })
    }),
  )

  // UC-05/06 step 1: resolve a scanned QR code to equipment and its booking.
  app.get(
    "/api/scan/:code",
    ...guard(...staff),
    asyncRoute(async (req, res) => {
      const item = equipment.find((entry) => entry.qrCode === req.params.code)
      if (!item) {
        return res
          .status(404)
          .json({ message: "QR кодод тохирох төхөөрөмж алга." })
      }
      const bookings = await store.listEquipmentBookings(item.id)
      const day = today(now())
      const active =
        bookings.find((booking) =>
          ["checked_out", "overdue"].includes(booking.status),
        ) ??
        bookings.find(
          (booking) =>
            booking.status === "approved" &&
            booking.startDate <= day &&
            day <= booking.endDate,
        ) ??
        null
      return res.json({ equipment: item, booking: active })
    }),
  )

  // FR-14: managers review and decide booking requests.
  app.get(
    "/api/manage/bookings",
    ...guard(...managers),
    asyncRoute(async (req, res) => {
      const status =
        typeof req.query.status === "string" ? req.query.status : undefined
      return res.json({ items: await store.listBookings({ status }) })
    }),
  )

  app.patch(
    "/api/bookings/:id/decision",
    ...guard(...managers),
    asyncRoute(async (req, res) => {
      const decision = req.body?.decision
      if (!["approved", "rejected"].includes(decision)) {
        return badRequest(res, "Шийдвэр нь approved эсвэл rejected байна.")
      }
      const booking = await loadBooking(req, res)
      if (!booking) return undefined
      const updated = await store.updateBookingStatus(
        booking.id,
        ["requested"],
        {
          status: decision,
          decidedBy: req.authenticatedUser.id,
          decidedAt: now().toISOString(),
        },
      )
      if (!updated) {
        return res
          .status(409)
          .json({ message: "Зөвхөн хүлээгдэж буй захиалгыг шийдвэрлэнэ." })
      }
      await store.addNotification(
        makeNotification({
          userId: booking.userId,
          title:
            decision === "approved"
              ? "Захиалга зөвшөөрөгдлөө"
              : "Захиалгаас татгалзлаа",
          meta: `${findEquipment(booking.equipmentId)?.name ?? booking.equipmentId} · ${booking.startDate} – ${booking.endDate}`,
          type: decision === "approved" ? "success" : "warning",
        }),
      )
      return res.json({ booking: updated })
    }),
  )

  // Photos for check-out / check-in / issue reports.
  app.post(
    "/api/rental-photos",
    ...guard(),
    photoBodyParser,
    asyncRoute(async (req, res) => {
      const mimeType = req.get("content-type")
      if (!hasImageSignature(req.body, mimeType)) {
        return badRequest(res, "JPG, PNG эсвэл WebP зураг сонгоно уу.")
      }
      const photo = {
        id: crypto.randomUUID(),
        uploadedBy: req.authenticatedUser.id,
        mimeType,
        imageData: req.body,
      }
      await store.savePhoto(photo)
      return res.status(201).json({
        id: photo.id,
        url: `/api/rental-photos/${photo.id}`,
      })
    }),
  )

  app.get(
    "/api/rental-photos/:id",
    ...guard(),
    asyncRoute(async (req, res) => {
      const photo = await store.getPhoto(req.params.id)
      if (
        !photo ||
        (!isStaff(req.authenticatedUser) &&
          photo.uploadedBy !== req.authenticatedUser.id)
      ) {
        return res.status(404).json({ message: "Зураг олдсонгүй." })
      }
      res.set({
        "Cache-Control": "private, no-store",
        "Content-Type": photo.mimeType,
        "X-Content-Type-Options": "nosniff",
      })
      return res.send(photo.imageData)
    }),
  )

  // FR-15: check-out with photos and checklist.
  app.post(
    "/api/bookings/:id/check-out",
    ...guard(...staff),
    asyncRoute(async (req, res) => {
      const booking = await loadBooking(req, res)
      if (!booking) return undefined
      const photoIds = await validatePhotoIds(req.body?.photoIds, {
        required: true,
        user: req.authenticatedUser,
      })
      if (!photoIds) {
        return badRequest(res, "Олгохын өмнө дор хаяж нэг зураг оруулна уу.")
      }
      const checklist = validateChecklist(req.body?.checklist)
      if (!checklist) return badRequest(res, "Checklist-ийг бөглөнө үү.")
      const note = cleanText(req.body?.note ?? "", 1000)
      if (note === null)
        return badRequest(res, "Тайлбар 1000 тэмдэгтээс ихгүй.")

      const result = await store.recordCheckEvent({
        event: {
          id: crypto.randomUUID(),
          bookingId: booking.id,
          type: "OUT",
          staffId: req.authenticatedUser.id,
          photoIds,
          checklist,
          note,
          damage: false,
          createdAt: now().toISOString(),
          allowedFrom: ["approved"],
        },
        bookingStatus: "checked_out",
      })
      if (!result) {
        return res
          .status(409)
          .json({ message: "Зөвхөн зөвшөөрөгдсөн захиалгыг олгоно." })
      }
      await setEquipmentStatus(booking.equipmentId, equipmentStatus.rented)
      return res.status(201).json(result)
    }),
  )

  // FR-16 / UC-06: check-in, damage creates a maintenance task.
  app.post(
    "/api/bookings/:id/check-in",
    ...guard(...staff),
    asyncRoute(async (req, res) => {
      const booking = await loadBooking(req, res)
      if (!booking) return undefined
      const photoIds = await validatePhotoIds(req.body?.photoIds, {
        required: true,
        user: req.authenticatedUser,
      })
      if (!photoIds) {
        return badRequest(res, "Хүлээн авахдаа дор хаяж нэг зураг оруулна уу.")
      }
      const checklist = validateChecklist(req.body?.checklist)
      if (!checklist) return badRequest(res, "Checklist-ийг бөглөнө үү.")
      const damageNote = cleanText(req.body?.damageNote ?? "", 1000)
      if (damageNote === null) {
        return badRequest(res, "Эвдрэлийн тайлбар 1000 тэмдэгтээс ихгүй.")
      }

      const createdAt = now().toISOString()
      const damaged = damageNote.length > 0
      const maintenanceTask = damaged
        ? {
            id: crypto.randomUUID(),
            equipmentId: booking.equipmentId,
            bookingId: booking.id,
            issueId: null,
            description: damageNote,
            status: "open",
            assigneeId: null,
            createdAt,
            updatedAt: createdAt,
          }
        : null
      const result = await store.recordCheckEvent({
        event: {
          id: crypto.randomUUID(),
          bookingId: booking.id,
          type: "IN",
          staffId: req.authenticatedUser.id,
          photoIds,
          checklist,
          note: damageNote,
          damage: damaged,
          createdAt,
          allowedFrom: ["checked_out", "overdue"],
        },
        bookingStatus: "completed",
        maintenanceTask,
      })
      if (!result) {
        return res
          .status(409)
          .json({ message: "Зөвхөн олгогдсон түрээсийг хүлээн авна." })
      }

      await setEquipmentStatus(
        booking.equipmentId,
        damaged ? equipmentStatus.maintenance : equipmentStatus.available,
      )
      if (damaged) {
        await store.addNotification(
          makeNotification({
            role: "fixer",
            title: "Шинэ засварын даалгавар",
            meta: `${findEquipment(booking.equipmentId)?.name ?? booking.equipmentId} · ${damageNote}`,
            type: "warning",
          }),
        )
      }
      return res.status(201).json({
        ...result,
        maintenanceTask,
        overdueDays: Math.max(0, daysBetween(booking.endDate, today(now()))),
      })
    }),
  )

  // FR-16: check-out and check-in records side by side.
  app.get(
    "/api/bookings/:id/check-events",
    ...guard(),
    asyncRoute(async (req, res) => {
      const booking = await loadBooking(req, res)
      if (!booking) return undefined
      if (
        !isStaff(req.authenticatedUser) &&
        booking.userId !== req.authenticatedUser.id
      ) {
        return res.status(404).json({ message: "Захиалга олдсонгүй." })
      }
      const events = await store.listCheckEvents(booking.id)
      const withUrls = (event) =>
        event
          ? {
              ...event,
              photoUrls: event.photoIds.map((id) => `/api/rental-photos/${id}`),
            }
          : null
      return res.json({
        checkOut: withUrls(events.find((event) => event.type === "OUT")),
        checkIn: withUrls(events.find((event) => event.type === "IN")),
      })
    }),
  )

  // FR-18 / UC-07: renter reports a problem from the field.
  app.post(
    "/api/bookings/:id/issues",
    ...guard(),
    asyncRoute(async (req, res) => {
      const booking = await loadBooking(req, res)
      if (!booking) return undefined
      if (booking.userId !== req.authenticatedUser.id) {
        return res.status(404).json({ message: "Захиалга олдсонгүй." })
      }
      if (!["checked_out", "overdue"].includes(booking.status)) {
        return res
          .status(409)
          .json({ message: "Идэвхтэй түрээсийн үед асуудал мэдэгдэнэ." })
      }
      const category = cleanText(req.body?.category, 80)
      const description = cleanText(req.body?.description, 1000)
      if (!category || !description) {
        return badRequest(res, "Асуудлын төрөл, тайлбарыг оруулна уу.")
      }
      const photoIds = await validatePhotoIds(req.body?.photoIds, {
        required: false,
        user: req.authenticatedUser,
      })
      if (!photoIds) return badRequest(res, "Хавсаргасан зураг буруу байна.")

      const createdAt = now().toISOString()
      const issue = await store.createIssue({
        id: crypto.randomUUID(),
        bookingId: booking.id,
        equipmentId: booking.equipmentId,
        reporterId: req.authenticatedUser.id,
        category,
        description,
        photoIds,
        status: "open",
        createdAt,
        updatedAt: createdAt,
      })
      const meta = `${findEquipment(booking.equipmentId)?.name ?? booking.equipmentId} · ${category}`
      for (const role of ["fixer", "manager"]) {
        await store.addNotification(
          makeNotification({
            role,
            title: "Талбайгаас асуудал мэдэгдлээ",
            meta,
            type: "warning",
          }),
        )
      }
      return res.status(201).json({ issue })
    }),
  )

  app.get(
    "/api/issues",
    ...guard(...staff),
    asyncRoute(async (req, res) =>
      res.json({ items: await store.listIssues() }),
    ),
  )

  app.patch(
    "/api/issues/:id",
    ...guard(...staff),
    asyncRoute(async (req, res) => {
      if (!["open", "in_progress", "resolved"].includes(req.body?.status)) {
        return badRequest(
          res,
          "Төлөв нь open, in_progress эсвэл resolved байна.",
        )
      }
      const issue = await store.updateIssueStatus(
        req.params.id,
        req.body.status,
      )
      if (!issue) return res.status(404).json({ message: "Асуудал олдсонгүй." })
      return res.json({ issue })
    }),
  )

  // FR-19: technicians work maintenance tasks and release the equipment.
  app.get(
    "/api/maintenance-tasks",
    ...guard(...staff),
    asyncRoute(async (req, res) =>
      res.json({ items: await store.listMaintenanceTasks() }),
    ),
  )

  app.patch(
    "/api/maintenance-tasks/:id",
    ...guard(...staff),
    asyncRoute(async (req, res) => {
      if (!["open", "in_progress", "done"].includes(req.body?.status)) {
        return badRequest(res, "Төлөв нь open, in_progress эсвэл done байна.")
      }
      const task = await store.updateMaintenanceTask(req.params.id, {
        status: req.body.status,
        assigneeId:
          req.authenticatedUser.role === "fixer"
            ? req.authenticatedUser.id
            : undefined,
      })
      if (!task)
        return res.status(404).json({ message: "Даалгавар олдсонгүй." })
      if (task.status === "done") {
        await setEquipmentStatus(task.equipmentId, equipmentStatus.available)
      }
      return res.json({ task })
    }),
  )

  app.get(
    "/api/me/notifications",
    ...guard(),
    asyncRoute(async (req, res) =>
      res.json({
        items: await store.listNotifications({
          userId: req.authenticatedUser.id,
          role: req.authenticatedUser.role,
        }),
      }),
    ),
  )
}
