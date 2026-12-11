import crypto from "node:crypto"
import { requireAuthenticatedUser } from "./auth-middleware.mjs"
import { createRentalStore, makeNotification } from "./rental-store.mjs"

const validDate = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value

const validateBooking = (body, equipment) => {
  const equipmentId =
    typeof body?.equipmentId === "string" ? body.equipmentId.trim() : ""
  const item = equipment.find((entry) => entry.id === equipmentId)
  const address =
    typeof body?.worksiteAddress === "string" ? body.worksiteAddress.trim() : ""
  const notes = typeof body?.notes === "string" ? body.notes.trim() : ""
  const { latitude, longitude } = body?.coordinates ?? {}

  if (!item) return { error: "Төхөөрөмжөө зөв сонгоно уу." }
  if (!address || address.length > 300) {
    return { error: "Ажлын газрын хаягаа 1-300 тэмдэгтээр оруулна уу." }
  }
  if (
    typeof latitude !== "number" ||
    !Number.isFinite(latitude) ||
    latitude < -90 ||
    latitude > 90 ||
    typeof longitude !== "number" ||
    !Number.isFinite(longitude) ||
    longitude < -180 ||
    longitude > 180
  ) {
    return { error: "Газрын зураг дээр pin-ээр ажлын байршлаа сонгоно уу." }
  }
  if (
    !validDate(body?.startDate) ||
    !validDate(body?.endDate) ||
    body.endDate < body.startDate
  ) {
    return { error: "Түрээсийн эхлэх, дуусах огноог зөв сонгоно уу." }
  }
  if (
    typeof body?.startTime !== "string" ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.startTime) ||
    typeof body?.endTime !== "string" ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.endTime)
  ) {
    return { error: "Эхлэх болон дуусах цагийг зөв сонгоно уу." }
  }
  if (notes.length > 1000) {
    return { error: "Нэмэлт тайлбар 1000 тэмдэгтээс хэтэрч болохгүй." }
  }

  const rentalDays = Number(body.rentalDays)
  if (!Number.isInteger(rentalDays) || rentalDays < 1 || rentalDays > 365) {
    return { error: "Түрээсийн хоногийг зөв оруулна уу." }
  }

  return {
    booking: {
      equipmentId,
      equipmentName: item.name,
      startDate: body.startDate,
      endDate: body.endDate,
      startTime: body.startTime,
      endTime: body.endTime,
      rentalDays,
      worksiteAddress: address,
      coordinates: { latitude, longitude },
      notes,
    },
  }
}

export const registerBookingRoutes = (
  app,
  {
    pool,
    authStore,
    equipment,
    memoryStore = false,
    rentalStore = createRentalStore({ pool, memoryStore }),
  },
) => {
  const requireUser = requireAuthenticatedUser(authStore)
  const memoryLocations = new Map()

  app.get("/api/worksite-location", requireUser, async (req, res, next) => {
    try {
      if (pool) {
        const result = await pool.query(
          `SELECT address, latitude, longitude, updated_at AS "updatedAt"
           FROM worksite_locations WHERE user_id = $1`,
          [req.authenticatedUser.id],
        )
        const row = result.rows[0]
        return res.json({
          location: row
            ? {
                address: row.address,
                coordinates: {
                  latitude: row.latitude,
                  longitude: row.longitude,
                },
                updatedAt: row.updatedAt,
              }
            : null,
        })
      }
      if (memoryStore) {
        return res.json({
          location: memoryLocations.get(req.authenticatedUser.id) ?? null,
        })
      }
      return res
        .status(503)
        .json({ message: "Байршлын сан тохируулагдаагүй байна." })
    } catch (error) {
      return next(error)
    }
  })

  app.put("/api/worksite-location", requireUser, async (req, res, next) => {
    const address =
      typeof req.body?.address === "string" ? req.body.address.trim() : ""
    const { latitude, longitude } = req.body?.coordinates ?? {}
    if (!address || address.length > 300) {
      return res
        .status(400)
        .json({ message: "Ажлын газрын хаягаа 1-300 тэмдэгтээр оруулна уу." })
    }
    if (
      typeof latitude !== "number" ||
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90 ||
      typeof longitude !== "number" ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180
    ) {
      return res
        .status(400)
        .json({ message: "Газрын зураг дээр pin-ээр байршлаа сонгоно уу." })
    }

    try {
      const location = {
        address,
        coordinates: { latitude, longitude },
        updatedAt: new Date().toISOString(),
      }
      if (pool) {
        const result = await pool.query(
          `INSERT INTO worksite_locations
            (user_id, address, latitude, longitude, updated_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (user_id) DO UPDATE
           SET address = EXCLUDED.address,
               latitude = EXCLUDED.latitude,
               longitude = EXCLUDED.longitude,
               updated_at = NOW()
           RETURNING address, latitude, longitude, updated_at AS "updatedAt"`,
          [req.authenticatedUser.id, address, latitude, longitude],
        )
        const saved = result.rows[0]
        return res.json({
          location: {
            address: saved.address,
            coordinates: {
              latitude: saved.latitude,
              longitude: saved.longitude,
            },
            updatedAt: saved.updatedAt,
          },
        })
      }
      if (memoryStore) {
        memoryLocations.set(req.authenticatedUser.id, location)
        return res.json({ location })
      }
      return res
        .status(503)
        .json({ message: "Байршлын сан тохируулагдаагүй байна." })
    } catch (error) {
      return next(error)
    }
  })

  app.post("/api/bookings", requireUser, async (req, res, next) => {
    const result = validateBooking(req.body, equipment)
    if (result.error) {
      return res.status(400).json({ message: result.error })
    }

    const booking = {
      id: crypto.randomUUID(),
      userId: req.authenticatedUser.id,
      ...result.booking,
      status: "requested",
      createdAt: new Date().toISOString(),
    }

    if (!rentalStore) {
      return res
        .status(503)
        .json({ message: "Захиалгын сан тохируулагдаагүй байна." })
    }

    try {
      const saved = await rentalStore.createBooking(booking)
      if (saved.conflict) {
        return res.status(409).json({
          message:
            "Энэ хугацаанд төхөөрөмж захиалагдсан байна. Өөр огноо сонгоно уу.",
        })
      }
      await rentalStore.addNotification(
        makeNotification({
          role: "manager",
          title: "Шинэ захиалгын хүсэлт",
          meta: `${result.booking.equipmentName} · ${booking.startDate} – ${booking.endDate}`,
          type: "calendar",
        }),
      )
      return res.status(201).json({
        booking: {
          ...saved.booking,
          equipmentName: result.booking.equipmentName,
        },
      })
    } catch (error) {
      return next(error)
    }
  })

  app.get("/api/bookings", requireUser, async (req, res, next) => {
    if (!rentalStore) {
      return res
        .status(503)
        .json({ message: "Захиалгын сан тохируулагдаагүй байна." })
    }
    try {
      return res.json({
        items: await rentalStore.listBookingsForUser(req.authenticatedUser.id),
      })
    } catch (error) {
      return next(error)
    }
  })

  return { rentalStore }
}

export const initializeBookingStore = async (pool) => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS worksite_locations (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      address TEXT NOT NULL CHECK (char_length(address) BETWEEN 1 AND 300),
      latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
      longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS equipment_bookings (
      id UUID PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      equipment_id TEXT NOT NULL,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      start_time TIME NOT NULL,
      end_time TIME NOT NULL,
      rental_days INTEGER NOT NULL CHECK (rental_days BETWEEN 1 AND 365),
      worksite_address TEXT NOT NULL CHECK (char_length(worksite_address) BETWEEN 1 AND 300),
      latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
      longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
      notes TEXT NOT NULL DEFAULT '' CHECK (char_length(notes) <= 1000),
      status TEXT NOT NULL DEFAULT 'requested'
        CHECK (status IN ('requested', 'approved', 'rejected', 'completed')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS equipment_bookings_user_created_idx
      ON equipment_bookings(user_id, created_at DESC);
  `)
}
