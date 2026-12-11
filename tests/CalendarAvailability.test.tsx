import { cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { api } from "../src/lib/api"
import { CalendarScreen } from "../src/mobile/screens/calendar"

vi.mock("../src/mobile/GoogleMapPicker", () => ({
  GoogleMapPicker: () => null,
}))

// User story: as a renter I want to see which days are already booked,
// so that I only request equipment on free days.
describe("CalendarScreen availability", () => {
  beforeEach(() => {
    vi.spyOn(api, "getWorksiteLocation").mockResolvedValue({ location: null })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  const bookedMidOctober = () =>
    vi.spyOn(api, "getAvailability").mockResolvedValue({
      equipmentId: "GEN-0162",
      status: "Бэлэн",
      booked: [
        { startDate: "2026-10-12", endDate: "2026-10-14", status: "approved" },
      ],
    })

  const renderCalendar = (createBooking = vi.fn(async () => {})) => {
    render(
      <CalendarScreen
        equipmentId="GEN-0162"
        onCreateBooking={createBooking}
        onNavigate={() => {}}
        sessionToken="renter-token"
      />,
    )
    return createBooking
  }

  const day = (value: string) =>
    screen.getByRole("button", { name: new RegExp(`${value}($|\\s)`) })

  it("marks every booked day and keeps free days selectable", async () => {
    const getAvailability = bookedMidOctober()
    renderCalendar()

    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /захиалгатай/ }),
      ).toHaveLength(3),
    )
    expect(getAvailability).toHaveBeenCalledWith("GEN-0162", "renter-token")
    for (const button of screen.getAllByRole("button", {
      name: /захиалгатай/,
    })) {
      expect(button).toBeDisabled()
    }
    expect(day("15")).toBeEnabled()
  })

  it("does not send a booking whose period includes a booked day", async () => {
    const user = userEvent.setup()
    bookedMidOctober()
    const createBooking = renderCalendar()
    await screen.findAllByRole("button", { name: /захиалгатай/ })

    await user.click(day("11"))
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Түрээслэх хоног" }),
      "2",
    )
    await user.click(screen.getByRole("button", { name: "Захиалга илгээх" }))

    expect(
      screen.getByText(
        "Сонгосон хугацаанд захиалгатай өдөр байна. Өөр огноо сонгоно уу.",
      ),
    ).toBeInTheDocument()
    expect(createBooking).not.toHaveBeenCalled()
  })

  it("tells the renter when booked days cannot be loaded", async () => {
    vi.spyOn(api, "getAvailability").mockRejectedValue(new Error("offline"))
    renderCalendar()

    expect(
      await screen.findByText("Захиалгатай өдрүүдийг ачаалж чадсангүй."),
    ).toBeInTheDocument()
  })

  it("does not ask for availability before the renter signs in", () => {
    const getAvailability = vi.spyOn(api, "getAvailability")
    render(<CalendarScreen equipmentId="GEN-0162" onNavigate={() => {}} />)

    expect(getAvailability).not.toHaveBeenCalled()
  })
})
