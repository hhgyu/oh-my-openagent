import { CredentialIdentityChanged, CredentialStoreError, isSameSignIn } from "./keystore"
import type { Credentials } from "./protocol"
import { type DeviceServiceHandoff, type Session, SessionEnded } from "./session"

const losesSignIn = (error: unknown): boolean =>
  error instanceof SessionEnded || error instanceof CredentialStoreError || error instanceof CredentialIdentityChanged

/**
 * Hands a stored sign-in to the device service, which renews it only when it needs its token (#16675). A renewal after
 * which the stored sign-in cannot be relied on any more is thrown, so the caller cannot report success; after any other
 * failure the sign-in is intact, the hand-off has reported why, and the answer is "not_handed_over". "signed_out": another
 * process removed the sign-in meanwhile. A sign-in that replaced it meanwhile is never renewed: CredentialIdentityChanged.
 */
export async function handOverSignIn(
  deviceService: Pick<DeviceServiceHandoff, "adopt">,
  session: Pick<Session, "accessSnapshot">,
  credentials: Credentials,
): Promise<"signed_in" | "signed_out" | "not_handed_over"> {
  let lost: { readonly error: unknown } | undefined
  let state: "signed_in" | "signed_out" = "signed_in"
  const handOff = await deviceService.adopt(credentials, async () => {
    try {
      const current = await session.accessSnapshot((stored) => isSameSignIn(stored, credentials))
      if (current === null) state = "signed_out"
      return current
    } catch (error) {
      if (losesSignIn(error)) lost = { error }
      throw error
    }
  })
  if (lost !== undefined) throw lost.error
  return state === "signed_out" ? state : (handOff ?? state)
}
