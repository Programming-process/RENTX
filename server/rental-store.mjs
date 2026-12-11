import crypto from "node:crypto"

// Booking states that hold the equipment's calendar slot.
export const blockingBookingStatuses = [
  "requested",
  "approved",
  "checked_out",
  "overdue",
]
export const bookingStatuses = [
  ...blockingBookingStatuses,
  "rejected",
  "completed",
]
export const equipmentStatus = {
  available: "Бэлэн",
  rented: "Түрээстэй",
  maintenance: "Засварт",
}

const newId = () => crypto.randomUUID()
const nowIso = () => new Date().toISOString()
const rangesOverlap = (a, b) =>
  a.startDate <= b.endDate && b.startDate <= a.endDate

const toDateString = (value) =>
  value instanceof Date ? value.toISOString().slice(0, 10) : value
const toIso = (value) => (value instanceof Date ? value.toISOString() : value)

/**
 * In-memory store used by tests and LOCAL_AUTH_MEMORY development mode.
 * Every method mirrors the PostgreSQL store below.
 */
export const createMemoryRentalStore = () => {
  const bookings = new Map()
  const checkEvents = []
  const issues = new Map()
  const tasks = new Map()
  const notifications = []
  const photos = new Map()

  const copy = (value) => (value ? structuredClone(value) : null)

  return {
    async initialize() {
      return []
    },
    async saveEquipment() {},
    async setEquipmentStatus() {},

    async createBooking(booking) {
      const conflict = [...bookings.values()].some(
        (saved) =>
          saved.equipmentId === booking.equipmentId &&
          blockingBookingStatuses.includes(saved.status) &&
          rangesOverlap(saved, booking),
      )
      if (conflict) return { conflict: true }
      const saved = { ...booking, dueReminderSent: false }
      bookings.set(saved.id, saved)
      return { booking: copy(saved) }
    },
    async getBooking(id) {
      return copy(bookings.get(id))
    },
    async listBookingsForUser(userId) {
      return [...bookings.values()]
        .filter((booking) => booking.userId === userId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 50)
        .map(copy)
    },
    async listBookings({ status } = {}) {
      return [...bookings.values()]
        .filter((booking) => !status || booking.status === status)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 200)
        .map(copy)
    },
    async listEquipmentBookings(equipmentId) {
      return [...bookings.values()]
        .filter(
          (booking) =>
            booking.equipmentId === equipmentId &&
            blockingBookingStatuses.includes(booking.status),
        )
        .sort((a, b) => a.startDate.localeCompare(b.startDate))
        .map(copy)
    },
    async updateBookingStatus(id, fromStatuses, patch) {
      const booking = bookings.get(id)
      if (!booking || !fromStatuses.includes(booking.status)) return null
      Object.assign(booking, patch)
      return copy(booking)
    },

    async recordCheckEvent({ event, bookingStatus, maintenanceTask }) {
      const booking = bookings.get(event.bookingId)
      if (!booking || !event.allowedFrom.includes(booking.status)) return null
      const { allowedFrom, ...saved } = event
      checkEvents.push(saved)
      booking.status = bookingStatus
      if (maintenanceTask) tasks.set(maintenanceTask.id, { ...maintenanceTask })
      return { event: copy(saved), booking: copy(booking) }
    },
    async listCheckEvents(bookingId) {
      return checkEvents
        .filter((event) => event.bookingId === bookingId)
        .map(copy)
    },

    async createIssue(issue) {
      issues.set(issue.id, { ...issue })
      return copy(issue)
    },
    async listIssues() {
      return [...issues.values()]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(copy)
    },
    async updateIssueStatus(id, status) {
      const issue = issues.get(id)
      if (!issue) return null
      issue.status = status
      issue.updatedAt = nowIso()
      return copy(issue)
    },

    async createMaintenanceTask(task) {
      tasks.set(task.id, { ...task })
      return copy(task)
    },
    async listMaintenanceTasks() {
      return [...tasks.values()]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(copy)
    },
    async updateMaintenanceTask(id, patch) {
      const task = tasks.get(id)
      if (!task) return null
      Object.assign(task, patch, { updatedAt: nowIso() })
      return copy(task)
    },

    async addNotification(notification) {
      notifications.unshift({ ...notification })
    },
    async listNotifications({ userId, role }) {
      return notifications
        .filter((entry) => entry.userId === userId || entry.role === role)
        .slice(0, 50)
        .map(copy)
    },

    async savePhoto(photo) {
      photos.set(photo.id, { ...photo })
    },
    async getPhoto(id) {
      return photos.get(id) ?? null
    },
  }
}

const bookingColumns = `id, user_id AS "userId", equipment_id AS "equipmentId",
  start_date AS "startDate", end_date AS "endDate", start_time AS "startTime",
  end_time AS "endTime", rental_days AS "rentalDays",
  worksite_address AS "worksiteAddress", latitude, longitude, notes, status,
  decided_by AS "decidedBy", decided_at AS "decidedAt",
  due_reminder_sent AS "dueReminderSent", created_at AS "createdAt"`

const bookingFromRow = (row) => {
  if (!row) return null
  const { latitude, longitude, ...booking } = row
  return {
    ...booking,
    startDate: toDateString(booking.startDate),
    endDate: toDateString(booking.endDate),
    startTime: String(booking.startTime).slice(0, 5),
    endTime: String(booking.endTime).slice(0, 5),
    decidedAt: toIso(booking.decidedAt),
    createdAt: toIso(booking.createdAt),
    coordinates: { latitude, longitude },
  }
}

const taskColumns = `id, equipment_id AS "equipmentId", booking_id AS "bookingId",
  issue_id AS "issueId", description, status, assignee_id AS "assigneeId",
  created_at AS "createdAt", updated_at AS "updatedAt"`
const issueColumns = `id, booking_id AS "bookingId", equipment_id AS "equipmentId",
  reporter_id AS "reporterId", category, description, photo_ids AS "photoIds",
  status, created_at AS "createdAt", updated_at AS "updatedAt"`
const withIsoDates = (row) =>
  row
    ? {
        ...row,
        createdAt: toIso(row.createdAt),
        updatedAt: toIso(row.updatedAt),
      }
    : null

const withTransaction = async (pool, work) => {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const result = await work(client)
    await client.query("COMMIT")
    return result
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

export const createPostgresRentalStore = (pool) => ({
  // Creates the tables and returns the equipment registry rows so the
  // in-memory equipment list can be synchronised with the database.
  async initialize(seedEquipment = []) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS equipment_registry (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        location TEXT NOT NULL DEFAULT '',
        qr_code TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'Бэлэн'
          CHECK (status IN ('Бэлэн', 'Түрээстэй', 'Засварт')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE equipment_bookings
        ADD COLUMN IF NOT EXISTS decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS due_reminder_sent BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE equipment_bookings
        DROP CONSTRAINT IF EXISTS equipment_bookings_status_check;
      ALTER TABLE equipment_bookings
        ADD CONSTRAINT equipment_bookings_status_check CHECK (status IN
          ('requested', 'approved', 'rejected', 'checked_out', 'overdue', 'completed'));
      CREATE INDEX IF NOT EXISTS equipment_bookings_equipment_dates_idx
        ON equipment_bookings(equipment_id, start_date, end_date);
      CREATE TABLE IF NOT EXISTS rental_photos (
        id UUID PRIMARY KEY,
        uploaded_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
        image_data BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS check_events (
        id UUID PRIMARY KEY,
        booking_id UUID NOT NULL REFERENCES equipment_bookings(id) ON DELETE CASCADE,
        type TEXT NOT NULL CHECK (type IN ('OUT', 'IN')),
        staff_id TEXT NOT NULL REFERENCES users(id),
        photo_ids UUID[] NOT NULL,
        checklist JSONB NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        damage BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (booking_id, type)
      );
      CREATE TABLE IF NOT EXISTS issue_reports (
        id UUID PRIMARY KEY,
        booking_id UUID NOT NULL REFERENCES equipment_bookings(id) ON DELETE CASCADE,
        equipment_id TEXT NOT NULL,
        reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        description TEXT NOT NULL,
        photo_ids UUID[] NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'open'
          CHECK (status IN ('open', 'in_progress', 'resolved')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS maintenance_tasks (
        id UUID PRIMARY KEY,
        equipment_id TEXT NOT NULL,
        booking_id UUID REFERENCES equipment_bookings(id) ON DELETE SET NULL,
        issue_id UUID REFERENCES issue_reports(id) ON DELETE SET NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open'
          CHECK (status IN ('open', 'in_progress', 'done')),
        assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS user_notifications (
        id UUID PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        role TEXT,
        title TEXT NOT NULL,
        meta TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL DEFAULT 'info',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (user_id IS NOT NULL OR role IS NOT NULL)
      );
      CREATE INDEX IF NOT EXISTS user_notifications_user_idx
        ON user_notifications(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS user_notifications_role_idx
        ON user_notifications(role, created_at DESC);
    `)

    for (const item of seedEquipment) {
      await pool.query(
        `INSERT INTO equipment_registry (id, name, category, model, location, qr_code, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [
          item.id,
          item.name,
          item.category,
          item.model ?? "",
          item.location ?? "",
          item.qrCode,
          item.status,
        ],
      )
    }

    const result = await pool.query(
      `SELECT id, name, category, model, location, qr_code AS "qrCode", status
       FROM equipment_registry ORDER BY created_at, id`,
    )
    return result.rows
  },

  async saveEquipment(item) {
    const result = await pool.query(
      `INSERT INTO equipment_registry (id, name, category, model, location, qr_code, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT DO NOTHING RETURNING id`,
      [
        item.id,
        item.name,
        item.category,
        item.model,
        item.location,
        item.qrCode,
        item.status,
      ],
    )
    return result.rowCount > 0
  },

  async setEquipmentStatus(id, status) {
    await pool.query(
      `UPDATE equipment_registry SET status = $2 WHERE id = $1`,
      [id, status],
    )
  },

  async createBooking(booking) {
    return withTransaction(pool, async (client) => {
      // Serialise bookings per equipment so two concurrent requests for
      // the same dates cannot both pass the overlap check.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        booking.equipmentId,
      ])
      const conflict = await client.query(
        `SELECT 1 FROM equipment_bookings
         WHERE equipment_id = $1 AND status = ANY($2)
           AND start_date <= $4 AND end_date >= $3
         LIMIT 1`,
        [
          booking.equipmentId,
          blockingBookingStatuses,
          booking.startDate,
          booking.endDate,
        ],
      )
      if (conflict.rowCount > 0) return { conflict: true }

      const saved = await client.query(
        `INSERT INTO equipment_bookings
          (id, user_id, equipment_id, start_date, end_date, start_time, end_time,
           rental_days, worksite_address, latitude, longitude, notes, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING ${bookingColumns}`,
        [
          booking.id,
          booking.userId,
          booking.equipmentId,
          booking.startDate,
          booking.endDate,
          booking.startTime,
          booking.endTime,
          booking.rentalDays,
          booking.worksiteAddress,
          booking.coordinates.latitude,
          booking.coordinates.longitude,
          booking.notes,
          booking.status,
        ],
      )
      return { booking: bookingFromRow(saved.rows[0]) }
    })
  },

  async getBooking(id) {
    const result = await pool.query(
      `SELECT ${bookingColumns} FROM equipment_bookings WHERE id = $1`,
      [id],
    )
    return bookingFromRow(result.rows[0])
  },

  async listBookingsForUser(userId) {
    const result = await pool.query(
      `SELECT ${bookingColumns} FROM equipment_bookings
       WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [userId],
    )
    return result.rows.map(bookingFromRow)
  },

  async listBookings({ status } = {}) {
    const result = await pool.query(
      `SELECT ${bookingColumns} FROM equipment_bookings
       WHERE ($1::text IS NULL OR status = $1)
       ORDER BY created_at DESC LIMIT 200`,
      [status ?? null],
    )
    return result.rows.map(bookingFromRow)
  },

  async listEquipmentBookings(equipmentId) {
    const result = await pool.query(
      `SELECT ${bookingColumns} FROM equipment_bookings
       WHERE equipment_id = $1 AND status = ANY($2)
       ORDER BY start_date`,
      [equipmentId, blockingBookingStatuses],
    )
    return result.rows.map(bookingFromRow)
  },

  async updateBookingStatus(id, fromStatuses, patch) {
    const result = await pool.query(
      `UPDATE equipment_bookings
       SET status = COALESCE($3, status),
           decided_by = COALESCE($4, decided_by),
           decided_at = COALESCE($5, decided_at),
           due_reminder_sent = COALESCE($6, due_reminder_sent)
       WHERE id = $1 AND status = ANY($2)
       RETURNING ${bookingColumns}`,
      [
        id,
        fromStatuses,
        patch.status ?? null,
        patch.decidedBy ?? null,
        patch.decidedAt ?? null,
        patch.dueReminderSent ?? null,
      ],
    )
    return bookingFromRow(result.rows[0])
  },

  async recordCheckEvent({ event, bookingStatus, maintenanceTask }) {
    return withTransaction(pool, async (client) => {
      const updated = await client.query(
        `UPDATE equipment_bookings SET status = $2
         WHERE id = $1 AND status = ANY($3)
         RETURNING ${bookingColumns}`,
        [event.bookingId, bookingStatus, event.allowedFrom],
      )
      if (updated.rowCount === 0) return null

      await client.query(
        `INSERT INTO check_events
          (id, booking_id, type, staff_id, photo_ids, checklist, note, damage, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          event.id,
          event.bookingId,
          event.type,
          event.staffId,
          event.photoIds,
          JSON.stringify(event.checklist),
          event.note,
          event.damage,
          event.createdAt,
        ],
      )
      if (maintenanceTask) {
        await client.query(
          `INSERT INTO maintenance_tasks
            (id, equipment_id, booking_id, issue_id, description, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
          [
            maintenanceTask.id,
            maintenanceTask.equipmentId,
            maintenanceTask.bookingId,
            maintenanceTask.issueId,
            maintenanceTask.description,
            maintenanceTask.status,
            maintenanceTask.createdAt,
          ],
        )
      }
      const { allowedFrom, ...saved } = event
      return { event: saved, booking: bookingFromRow(updated.rows[0]) }
    })
  },

  async listCheckEvents(bookingId) {
    const result = await pool.query(
      `SELECT id, booking_id AS "bookingId", type, staff_id AS "staffId",
              photo_ids AS "photoIds", checklist, note, damage, created_at AS "createdAt"
       FROM check_events WHERE booking_id = $1 ORDER BY created_at`,
      [bookingId],
    )
    return result.rows.map((row) => ({
      ...row,
      createdAt: toIso(row.createdAt),
    }))
  },

  async createIssue(issue) {
    const result = await pool.query(
      `INSERT INTO issue_reports
        (id, booking_id, equipment_id, reporter_id, category, description, photo_ids, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
       RETURNING ${issueColumns}`,
      [
        issue.id,
        issue.bookingId,
        issue.equipmentId,
        issue.reporterId,
        issue.category,
        issue.description,
        issue.photoIds,
        issue.status,
        issue.createdAt,
      ],
    )
    return withIsoDates(result.rows[0])
  },

  async listIssues() {
    const result = await pool.query(
      `SELECT ${issueColumns} FROM issue_reports ORDER BY created_at DESC LIMIT 200`,
    )
    return result.rows.map(withIsoDates)
  },

  async updateIssueStatus(id, status) {
    const result = await pool.query(
      `UPDATE issue_reports SET status = $2, updated_at = NOW()
       WHERE id = $1 RETURNING ${issueColumns}`,
      [id, status],
    )
    return withIsoDates(result.rows[0])
  },

  async createMaintenanceTask(task) {
    const result = await pool.query(
      `INSERT INTO maintenance_tasks
        (id, equipment_id, booking_id, issue_id, description, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       RETURNING ${taskColumns}`,
      [
        task.id,
        task.equipmentId,
        task.bookingId,
        task.issueId,
        task.description,
        task.status,
        task.createdAt,
      ],
    )
    return withIsoDates(result.rows[0])
  },

  async listMaintenanceTasks() {
    const result = await pool.query(
      `SELECT ${taskColumns} FROM maintenance_tasks ORDER BY created_at DESC LIMIT 200`,
    )
    return result.rows.map(withIsoDates)
  },

  async updateMaintenanceTask(id, patch) {
    const result = await pool.query(
      `UPDATE maintenance_tasks
       SET status = COALESCE($2, status),
           assignee_id = COALESCE($3, assignee_id),
           updated_at = NOW()
       WHERE id = $1 RETURNING ${taskColumns}`,
      [id, patch.status ?? null, patch.assigneeId ?? null],
    )
    return withIsoDates(result.rows[0])
  },

  async addNotification(notification) {
    await pool.query(
      `INSERT INTO user_notifications (id, user_id, role, title, meta, type, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        notification.id,
        notification.userId,
        notification.role,
        notification.title,
        notification.meta,
        notification.type,
        notification.createdAt,
      ],
    )
  },

  async listNotifications({ userId, role }) {
    const result = await pool.query(
      `SELECT id, user_id AS "userId", role, title, meta, type, created_at AS "createdAt"
       FROM user_notifications
       WHERE user_id = $1 OR role = $2
       ORDER BY created_at DESC LIMIT 50`,
      [userId, role],
    )
    return result.rows.map((row) => ({
      ...row,
      createdAt: toIso(row.createdAt),
    }))
  },

  async savePhoto(photo) {
    await pool.query(
      `INSERT INTO rental_photos (id, uploaded_by, mime_type, image_data)
       VALUES ($1, $2, $3, $4)`,
      [photo.id, photo.uploadedBy, photo.mimeType, photo.imageData],
    )
  },

  async getPhoto(id) {
    if (!/^[\da-f-]{36}$/i.test(id)) return null
    const result = await pool.query(
      `SELECT id, uploaded_by AS "uploadedBy", mime_type AS "mimeType", image_data AS "imageData"
       FROM rental_photos WHERE id = $1`,
      [id],
    )
    return result.rows[0] ?? null
  },
})

export const createRentalStore = ({ pool, memoryStore }) =>
  pool
    ? createPostgresRentalStore(pool)
    : memoryStore
      ? createMemoryRentalStore()
      : null

export const makeNotification = ({
  userId = null,
  role = null,
  title,
  meta = "",
  type = "info",
}) => ({
  id: newId(),
  userId,
  role,
  title,
  meta,
  type,
  createdAt: nowIso(),
})
