import { describe, expect, test } from "bun:test"

import { handOverSignIn } from "./hand-over-sign-in"
import { CredentialStoreError } from "./keystore"
import { ApiRefusal, type Credentials } from "./protocol"
import { type DeviceServiceHandoff, type Session, SessionEnded } from "./session"
import { grant, privateKeys } from "./test-support"

const stored: Credentials = { ...grant, ...privateKeys }

/** A device service that needs the token and, like the real one, never throws. */
const needsToken: Pick<DeviceServiceHandoff, "adopt"> = {
  adopt: async (_credentials, renew) => void (await renew?.().catch(() => null)),
}

/** A store that still holds the sign-in being handed over. */
const update: Session["update"] = async (action) => action(stored)

describe("handing a stored sign-in to the device service (#16675)", () => {
  test.each([
    ["ended the session", new SessionEnded("ended", true, "device_revoked")],
    ["left the refresh unconfirmed", new SessionEnded("unconfirmed", false, "refresh_recovery_expired")],
    ["could not use the credential store", new CredentialStoreError("locked")],
  ])("#given a renewal that %s #then the caller gets that failure", async (_name, failure) => {
    const accessSnapshot = async () => Promise.reject(failure)
    expect(await handOverSignIn(needsToken, { accessSnapshot, update }, stored).catch((error: unknown) => error)).toBe(
      failure,
    )
  })

  test("#given a renewal the service only limits #then the sign-in still counts", async () => {
    const limited = new ApiRefusal("rate_limited", 429)
    const accessSnapshot = async () => Promise.reject(limited)
    expect(await handOverSignIn(needsToken, { accessSnapshot, update }, stored)).toBe("signed_in")
  })

  test("#given another process removed the sign-in #then it is reported as signed out", async () => {
    expect(await handOverSignIn(needsToken, { accessSnapshot: async () => null, update }, stored)).toBe("signed_out")
  })
})
