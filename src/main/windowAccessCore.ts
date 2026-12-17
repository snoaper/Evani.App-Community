// Window identities change during startup and pop-out teardown. Check the
// live identities on every request, even for an already registered handler.
export function createWindowAccess<Sender extends object>(d: {
  main(): Sender | null
  popout(sender: Sender): boolean
  untrusted: WeakSet<Sender>
}) {
  function appWindowSender(sender: Sender | null | undefined): boolean {
    return !!sender && !d.untrusted.has(sender) && (sender === d.main() || d.popout(sender))
  }

  function ownWindowOnly<Args extends unknown[], Result>(fn: (event: { sender: Sender }, ...args: Args) => Result) {
    return (event: { sender: Sender }, ...args: Args): Result => {
      if (!appWindowSender(event.sender)) throw Error("Not allowed: only Evani.App's own window can ask for this.")
      return fn(event, ...args)
    }
  }

  return { appWindowSender, ownWindowOnly }
}
