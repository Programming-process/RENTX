import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, describe, expect, it, vi } from "vitest"
import ErrorBoundary from "../src/ErrorBoundary"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const Broken = () => {
  throw new Error("render failed")
}

describe("ErrorBoundary", () => {
  it("renders its children while nothing fails", () => {
    render(
      <ErrorBoundary>
        <p>Хэвийн хуудас</p>
      </ErrorBoundary>,
    )

    expect(screen.getByText("Хэвийн хуудас")).toBeInTheDocument()
  })

  it("shows an error page with a reload button instead of a blank screen", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const reload = vi.fn()

    render(
      <ErrorBoundary onReload={reload}>
        <Broken />
      </ErrorBoundary>,
    )

    expect(screen.getByRole("alert")).toHaveTextContent("Алдаа гарлаа")
    await userEvent.click(screen.getByRole("button", { name: "Дахин ачаалах" }))
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
