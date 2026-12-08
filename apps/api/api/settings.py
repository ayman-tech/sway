"""User settings backed by Supabase."""

from __future__ import annotations

from api.auth import CurrentUser
from api.observability import timed_stage
from api.schemas import SettingsOut, SettingsUpdate
from postgrest.exceptions import APIError
from sway_core.datetime_utils import from_iso, to_iso

DEFAULT_SETTINGS = SettingsOut()


def get_user_settings(user: CurrentUser) -> SettingsOut:
    try:
        with timed_stage("supabase.settings.select"):
            res = user.client.table("user_settings").select("*").eq("user_id", user.id).limit(1).execute()
    except APIError as exc:
        if exc.args and isinstance(exc.args[0], dict) and exc.args[0].get("code") == "PGRST205":
            return DEFAULT_SETTINGS
        raise
    if not res.data:
        return DEFAULT_SETTINGS
    row = res.data[0]
    return SettingsOut(
        first_name=row.get("first_name"),
        last_name=row.get("last_name"),
        theme=row.get("theme") or "system",
        reminders_processed_through=from_iso(row.get("reminders_processed_through")),
        browser_notifications_enabled=bool(row.get("browser_notifications_enabled")),
        work_start_hour=row.get("work_start_hour") if row.get("work_start_hour") is not None else DEFAULT_SETTINGS.work_start_hour,
        work_end_hour=row.get("work_end_hour") or DEFAULT_SETTINGS.work_end_hour,
        work_weekly_goal_hours=row.get("work_weekly_goal_hours"),
    )


def update_user_settings(user: CurrentUser, payload: SettingsUpdate) -> SettingsOut:
    current = get_user_settings(user)
    merged = current.model_dump()
    for key, value in payload.model_dump(exclude_unset=True).items():
        merged[key] = value
    row = {
        "user_id": user.id,
        "first_name": (merged["first_name"] or "").strip() or None,
        "last_name": (merged["last_name"] or "").strip() or None,
        "theme": merged["theme"],
        "reminders_processed_through": to_iso(merged["reminders_processed_through"]),
        "browser_notifications_enabled": merged["browser_notifications_enabled"],
        "work_start_hour": merged["work_start_hour"],
        "work_end_hour": merged["work_end_hour"],
        "work_weekly_goal_hours": merged["work_weekly_goal_hours"],
    }
    try:
        user.client.table("user_settings").upsert(row).execute()
    except APIError as exc:
        if exc.args and isinstance(exc.args[0], dict) and exc.args[0].get("code") == "PGRST205":
            return SettingsOut(**merged)
        raise
    return get_user_settings(user)
