"""Adds the walkthrough's second user, who takes every step of the sign-in: new@accounts.test with a
temporary password, two-factor authentication on, and a recovery code known beforehand.
Run by servers.sh with the agent's settings: PMS_APP_DATABASE_URL and FNS_SECRET_KEY."""

import asyncio
import os
import time
from datetime import UTC, datetime, timedelta

from pms_agent.security import Security, _hash, _totp, _typed
from pms_agent.users import UserDirectory

EMAIL, TEMPORARY, RECOVERY = "new@accounts.test", "kq7m-xw3p-rt9z", "abcd-efgh-jkmn-pqrs"


async def main() -> None:
    directory = UserDirectory(os.environ["PMS_APP_DATABASE_URL"])
    security = Security(directory, os.environ["FNS_SECRET_KEY"])
    if before := await directory.get_by_email(EMAIL):
        await directory.delete(before.id, "")
    user = await directory.create({"name": "Leo New", "email": EMAIL, "hotel_ids": [1]}, TEMPORARY,
                                  datetime.now(UTC) + timedelta(days=7))
    secret = (await security.set_up(user))["secret"]
    assert await security.turn_on(user.id, _totp(secret).generate(time.time()).decode())
    async with directory._connect() as conn:
        await conn.execute("UPDATE app.user_security SET recovery_codes = %s WHERE user_id = %s",
                           ([_hash(_typed(RECOVERY))], user.id))
    await directory.close()


asyncio.run(main())
