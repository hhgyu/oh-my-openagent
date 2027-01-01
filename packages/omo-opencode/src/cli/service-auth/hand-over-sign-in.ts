import { CredentialIdentityChanged, CredentialStoreError, isSameSignIn } from "./keystore"
import type { Credentials } from "./protocol"
import { type DeviceServiceHandoff, type Session, SessionEnded } from "./session"

const losesSignIn = (error: unknown): boolean =>
  error instanceof SessionEnded || error instanceof CredentialStoreError || error instanceof CredentialIdentityChanged

/**
 * Hands a stored sign-in to the device service, which renews it only when it needs its token (#16675). A renewal after
 * which the stored sign-in cannot be relied on any more is thrown, so the caller cannot report success; after any other
 * failure the sign-in is intact, the hand-off has reported why, and the answer is "not_handed_over", or "unanswered" when
 * the service may hold it. "signed_out": another
 * process removed the sign-in meanwhile. A sign-in that replaced it meanwhile is never renewed or handed over:
 * CredentialIdentityChanged.
 */
export async function handOverSignIn(
  deviceService: Pick<DeviceServiceHandoff, "adopt">,
  session: Pick<Session, "accessSnapshot" | "update">,
  credentials: Credentials,
): Promise<"signed_in" | "signed_out" | "not_handed_over" | "unanswered"> {
  let lost: { readonly error: unknown } | undefined
  let signedOut = false
  const noting = async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step()
    } catch (error) {
      if (losesSignIn(error)) lost = { error }
      throw error
    }
  }
  const handOff = await deviceService.adopt(
    credentials,
    () =>
      noting(async () => {
        const current = await session.accessSnapshot((stored) => isSameSignIn(stored, credentials))
        if (current === null) signedOut = true
        return current
      }),
    // Under the credential lock, so no sign-in or sign-out lands between this read and the send.
    (send) =>
      noting(() =>
        session.update(async (stored) => {
          if (stored === null) {
            signedOut = true
            throw new Error("this device is no longer signed in")
          }
          if (!isSameSignIn(stored, credentials)) throw new CredentialIdentityChanged()
          return send()
        }),
      ),
  )
  if (lost !== undefined) throw lost.error
  return signedOut ? "signed_out" : (handOff ?? "signed_in")
}
