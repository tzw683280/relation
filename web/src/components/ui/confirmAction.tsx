import { createRoot } from 'react-dom/client'
import { Button } from './Button'
import { Dialog } from './Dialog'

/** Also usable from the non-React request/retry layer. Dismissing never grants consent. */
export function confirmAction(
  title: string,
  description: string,
  action: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const element = document.createElement('div')
    document.body.appendChild(element)
    const root = createRoot(element)
    const finish = (confirmed: boolean) => {
      root.unmount()
      element.remove()
      resolve(confirmed)
    }
    root.render(
      <Dialog
        open
        title={title}
        size="sm"
        onClose={() => finish(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => finish(false)}>
              取消
            </Button>
            <Button onClick={() => finish(true)}>{action}</Button>
          </>
        }
      >
        <p className="whitespace-pre-line text-sm leading-6 text-ink-soft">{description}</p>
      </Dialog>,
    )
  })
}
