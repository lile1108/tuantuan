"""Per-request directory for the account-only App. Demo stays on the fixture roster."""

from contextvars import ContextVar
from dataclasses import dataclass
from typing import Annotated

from fastapi import HTTPException
from pydantic import AfterValidator

LIMIT = 12


@dataclass(frozen=True)
class Principal:
    session: str
    member: int
    role: int
    roster: tuple
    revision: str
    clock: object


current: ContextVar[Principal | None] = ContextVar("app_principal", default=None)


def check_transaction(db):
    user = current.get()
    if (
        user
        and not db.execute(
            """SELECT 1 FROM login_sessions s JOIN household_users u ON u.account=s.account
        JOIN households h ON h.id=u.family WHERE s.digest=? AND s.expires>? AND u.member=? AND h.revision=?""",
            (user.session, user.clock(), user.member, user.revision),
        ).fetchone()
    ):
        raise HTTPException(409, "SESSION_CHANGED")


def actor(role: int):
    user = current.get()
    if user is not None and role != user.role:
        raise HTTPException(403, "WRONG_MEMBER")
    if user is None and not 0 <= role <= 2:
        raise ValueError("Invalid demo role")
    return role


def target(role: int):
    user = current.get()
    if not 0 <= role < (len(user.roster) if user else 3):
        raise ValueError("Invalid recipient")
    return role


Actor = Annotated[int, AfterValidator(actor)]
Target = Annotated[int, AfterValidator(target)]


class Directory:
    def __getitem__(self, index):
        return current.get().roster[index]

    def __len__(self):
        return len(current.get().roster)


def voice_owner(role):
    user = current.get()
    if user:
        actor(role)
        return user.member
    return role
