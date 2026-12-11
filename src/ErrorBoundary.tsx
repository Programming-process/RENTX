import { Component, type ReactNode } from "react"

type Props = {
  children: ReactNode
  onReload?: () => void
}

// Shows an error page when a screen crashes, instead of a blank window.
export default class ErrorBoundary extends Component<
  Props,
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children

    const reload = this.props.onReload ?? (() => window.location.reload())
    return (
      <main
        className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#f4f7f8] p-6 text-center text-[#14212a]"
        role="alert"
      >
        <h1 className="text-xl font-bold">Алдаа гарлаа</h1>
        <p className="text-sm text-[#42515d]">
          Хуудсыг дахин ачаална уу. Алдаа давтагдвал дэмжлэгийн багт хандана
          уу.
        </p>
        <button
          className="rounded-lg bg-[#1677a8] px-4 py-2 text-sm font-bold text-white"
          onClick={reload}
          type="button"
        >
          Дахин ачаалах
        </button>
      </main>
    )
  }
}
