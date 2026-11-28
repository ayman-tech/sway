"""FastAPI application for Sway web."""

from __future__ import annotations

import logging
import os
import uuid
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta
from time import perf_counter

import httpx
from fastapi import Depends, FastAPI, HTTPException, Query, Request, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, RedirectResponse
from postgrest.exceptions import APIError as PostgrestAPIError
from sway_core.datetime_utils import from_iso, utc_now
from sway_core.reminders import reminder_events_between

from api.api_keys import generate_api_key, get_api_key, revoke_api_key
from api.auth import CurrentUser, get_current_user
from api.availability_shares import create_share, get_share
from api.config import get_settings
from api.google_integration import (
    connect_url,
    disconnect,
    google_status,
    oauth_callback,
    save_credentials,
    sync_google,
)
from api.observability import bind_request_id, log_upstream_failure, reset_request_id
from api.schemas import (
    ApiKeyOut,
    AvailabilityShareCreate,
    AvailabilityShareCreatedOut,
    AvailabilityShareOut,
    GoogleConnectUrlOut,
    GoogleCredentialsUpdate,
    GoogleStatusOut,
    GoogleSyncOut,
    MeOut,
    ReminderBatchOut,
    ReminderOut,
    SettingsOut,
    SettingsUpdate,
    TaskCreate,
    TaskGroupOut,
    TaskOut,
    TaskUpdate,
    WorkLogEntryOut,
    WorkLogPut,
)
from api.settings import get_user_settings, update_user_settings
from api.worklog import list_entries, put_entry
from api.push import router as push_router
from api.supabase_clients import close_supabase_clients, initialize_supabase_clients
from api.upstream_errors import retryable_gateway_status
from api.tasks import (
    TaskStore,
    calendar_for,
    complete_task,
    completed_for,
    completed_due_count,
    create_task,
    delete_task,
    groups_for,
    later_for,
    skip_occurrence,
    task_out,
    uncomplete_task,
    update_task,
)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    initialize_supabase_clients()
    try:
        yield
    finally:
        close_supabase_clients()


app = FastAPI(title="Sway API", lifespan=lifespan)
app.include_router(push_router)
timing_logger = logging.getLogger("uvicorn.error")

settings = get_settings()
app.add_middleware(
    CORSMiddleware,
    allow_origins=[settings.web_public_url, "http://localhost:3010"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Request-ID", "Server-Timing"],
)


def _upstream_error(status_code: int, detail: str) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"detail": detail})


@app.exception_handler(PostgrestAPIError)
async def supabase_gateway_error(_request: Request, exc: PostgrestAPIError) -> JSONResponse:
    upstream_status = retryable_gateway_status(exc)
    if upstream_status is None:
        # Preserve existing behavior for genuine database/auth/validation errors.
        raise exc
    log_upstream_failure("data_gateway_response", exc, upstream_status=upstream_status)
    return _upstream_error(status.HTTP_503_SERVICE_UNAVAILABLE, "Data service is temporarily unavailable. Please try again.")


@app.exception_handler(httpx.PoolTimeout)
async def supabase_pool_timeout(_request: Request, exc: httpx.PoolTimeout) -> JSONResponse:
    log_upstream_failure("data_pool", exc)
    return _upstream_error(status.HTTP_503_SERVICE_UNAVAILABLE, "Data service is busy.")


@app.exception_handler(httpx.TimeoutException)
async def supabase_timeout(_request: Request, exc: httpx.TimeoutException) -> JSONResponse:
    log_upstream_failure("data_timeout", exc)
    return _upstream_error(status.HTTP_504_GATEWAY_TIMEOUT, "Data service timed out.")


@app.exception_handler(httpx.TransportError)
async def supabase_transport_error(_request: Request, exc: httpx.TransportError) -> JSONResponse:
    log_upstream_failure("data_connection", exc)
    return _upstream_error(status.HTTP_503_SERVICE_UNAVAILABLE, "Data service is unavailable.")


@app.middleware("http")
async def request_timing(request: Request, call_next):
    request_id = uuid.uuid4().hex[:12]
    request_token = bind_request_id(request_id)
    pid = os.getpid()
    started = perf_counter()
    timing_logger.info(
        "timing request_start request_id=%s pid=%s method=%s path=%s",
        request_id,
        pid,
        request.method,
        request.url.path,
    )
    try:
        response = await call_next(request)
    except Exception as exc:
        duration_ms = (perf_counter() - started) * 1000
        timing_logger.warning(
            "timing request_error request_id=%s pid=%s method=%s path=%s duration_ms=%.1f error_type=%s",
            request_id,
            pid,
            request.method,
            request.url.path,
            duration_ms,
            type(exc).__name__,
        )
        raise
    else:
        duration_ms = (perf_counter() - started) * 1000
        response.headers["X-Request-ID"] = request_id
        response.headers["Server-Timing"] = f"app;dur={duration_ms:.1f}"
        timing_logger.info(
            "timing request_complete request_id=%s pid=%s method=%s path=%s status=%s duration_ms=%.1f",
            request_id,
            pid,
            request.method,
            request.url.path,
            response.status_code,
            duration_ms,
        )
        return response
    finally:
        reset_request_id(request_token)


@app.get("/health")
def health() -> dict[str, str]:
    return {"ok": "true"}


@app.get("/auth/me", response_model=MeOut)
def me(user: CurrentUser = Depends(get_current_user)) -> MeOut:
    return MeOut(id=user.id, email=user.email)


@app.get("/me/api-key", response_model=ApiKeyOut)
def get_api_key_route(user: CurrentUser = Depends(get_current_user)) -> ApiKeyOut:
    if user.is_api_key:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Use your session token to manage API keys.")
    return get_api_key(user)


@app.post("/me/api-key", response_model=ApiKeyOut)
def post_api_key_route(user: CurrentUser = Depends(get_current_user)) -> ApiKeyOut:
    if user.is_api_key:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Use your session token to manage API keys.")
    return generate_api_key(user)


@app.delete("/me/api-key", status_code=204)
def delete_api_key_route(user: CurrentUser = Depends(get_current_user)) -> None:
    if user.is_api_key:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Use your session token to manage API keys.")
    revoke_api_key(user)


@app.get("/tasks", response_model=list[TaskOut])
def list_tasks(user: CurrentUser = Depends(get_current_user)) -> list[TaskOut]:
    return [task_out(task) for task in TaskStore(user).list_active()]


@app.post("/tasks", response_model=TaskOut)
def post_task(payload: TaskCreate, user: CurrentUser = Depends(get_current_user)) -> TaskOut:
    return task_out(create_task(user, payload))


@app.patch("/tasks/{task_id}", response_model=TaskOut)
def patch_task(task_id: str, payload: TaskUpdate, user: CurrentUser = Depends(get_current_user)) -> TaskOut:
    return task_out(update_task(user, task_id, payload))


@app.delete("/tasks/{task_id}", status_code=204)
def remove_task(task_id: str, user: CurrentUser = Depends(get_current_user)) -> None:
    delete_task(user, task_id)


@app.post("/tasks/{task_id}/complete", response_model=TaskOut)
def post_complete(task_id: str, user: CurrentUser = Depends(get_current_user)) -> TaskOut:
    return task_out(complete_task(user, task_id))


@app.post("/tasks/{task_id}/uncomplete", response_model=TaskOut)
def post_uncomplete(task_id: str, user: CurrentUser = Depends(get_current_user)) -> TaskOut:
    return task_out(uncomplete_task(user, task_id))


@app.post("/tasks/{task_id}/skip-occurrence", status_code=204)
def post_skip(task_id: str, user: CurrentUser = Depends(get_current_user)) -> None:
    skip_occurrence(user, task_id)


@app.get("/tasks/groups", response_model=list[TaskGroupOut])
def get_groups(timezone_name: str = "UTC", user: CurrentUser = Depends(get_current_user), horizon_days: int = Query(default=30, ge=7, le=30)) -> list[TaskGroupOut]:
    return [
        TaskGroupOut(label=group.label, overdue=group.overdue, tasks=[task_out(t) for t in group.tasks], has_more=group.has_more)
        for group in groups_for(user, timezone_name, horizon_days)
    ]


@app.get("/tasks/later", response_model=list[TaskOut])
def get_later(start_date: date, end_date: date, timezone_name: str = "UTC", user: CurrentUser = Depends(get_current_user)) -> list[TaskOut]:
    return [task_out(task) for task in later_for(user, start_date, end_date, timezone_name)]


@app.get("/tasks/completed/count")
def get_completed_due_count(day: date, timezone_name: str = "UTC", user: CurrentUser = Depends(get_current_user)) -> int:
    return completed_due_count(user, day, timezone_name)


@app.get("/tasks/completed", response_model=list[TaskGroupOut])
def get_completed(user: CurrentUser = Depends(get_current_user)) -> list[TaskGroupOut]:
    return [
        TaskGroupOut(label=group.label, overdue=group.overdue, tasks=[task_out(t) for t in group.tasks])
        for group in completed_for(user)
    ]


@app.get("/tasks/calendar", response_model=list[TaskOut])
def get_calendar(
    start: datetime,
    end: datetime,
    start_date: date,
    end_date: date,
    user: CurrentUser = Depends(get_current_user),
) -> list[TaskOut]:
    return [task_out(task) for task in calendar_for(user, start, end, start_date, end_date)]


@app.post("/availability-shares", response_model=AvailabilityShareCreatedOut)
def post_availability_share(
    payload: AvailabilityShareCreate,
    user: CurrentUser = Depends(get_current_user),
) -> AvailabilityShareCreatedOut:
    if user.is_api_key:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Not available via API key.")
    return create_share(user, payload)


@app.get("/availability-shares/{token}", response_model=AvailabilityShareOut)
def get_availability_share(token: str) -> AvailabilityShareOut:
    return get_share(token)


@app.get("/settings", response_model=SettingsOut)
def get_settings_endpoint(user: CurrentUser = Depends(get_current_user)) -> SettingsOut:
    return get_user_settings(user)


@app.patch("/settings", response_model=SettingsOut)
def patch_settings(payload: SettingsUpdate, user: CurrentUser = Depends(get_current_user)) -> SettingsOut:
    if user.is_api_key:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Not available via API key.")
    return update_user_settings(user, payload)


@app.get("/worklog", response_model=list[WorkLogEntryOut])
def get_worklog(today: date, user: CurrentUser = Depends(get_current_user)) -> list[WorkLogEntryOut]:
    return list_entries(user, today)


@app.put("/worklog/{entry_date}/{hour}", response_model=WorkLogEntryOut)
def put_worklog(
    entry_date: date,
    hour: int,
    payload: WorkLogPut,
    user: CurrentUser = Depends(get_current_user),
) -> WorkLogEntryOut:
    return put_entry(user, entry_date, hour, payload.note, payload.today)


@app.get("/reminders/due", response_model=ReminderBatchOut)
def due_reminders(since: str | None = None, user: CurrentUser = Depends(get_current_user)) -> ReminderBatchOut:
    processed_through = utc_now()
    start = from_iso(since) or (processed_through - timedelta(minutes=1))
    end = processed_through
    events = [
        event for event in reminder_events_between(TaskStore(user).list_active(), start, end)
        if start < event.fire_at <= processed_through
    ]
    return ReminderBatchOut(
        processed_through=processed_through,
        reminders=[
            ReminderOut(
                fire_at=event.fire_at,
                occurrence=event.occurrence,
                kind=event.kind,
                task=task_out(event.task),
            )
            for event in sorted(events, key=lambda e: e.fire_at)
        ],
    )


@app.get("/integrations/google/status", response_model=GoogleStatusOut)
def get_google_status(user: CurrentUser = Depends(get_current_user)) -> GoogleStatusOut:
    return google_status(user)


@app.put("/integrations/google/credentials", response_model=GoogleConnectUrlOut)
def put_google_credentials(
    payload: GoogleCredentialsUpdate,
    user: CurrentUser = Depends(get_current_user),
) -> GoogleConnectUrlOut:
    if user.is_api_key:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Not available via API key.")
    return GoogleConnectUrlOut(url=save_credentials(user, payload))


@app.get("/integrations/google/connect-url", response_model=GoogleConnectUrlOut)
def get_google_connect_url(user: CurrentUser = Depends(get_current_user)) -> GoogleConnectUrlOut:
    return GoogleConnectUrlOut(url=connect_url(user))


@app.get("/integrations/google/callback")
def google_callback(code: str, state: str) -> RedirectResponse:
    return RedirectResponse(url=oauth_callback(code, state), status_code=302)


@app.post("/integrations/google/sync", response_model=GoogleSyncOut)
def post_google_sync(
    force: bool = False,
    user: CurrentUser = Depends(get_current_user),
) -> GoogleSyncOut:
    if user.is_api_key:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Not available via API key.")
    return sync_google(user, force=force)


@app.delete("/integrations/google", status_code=204)
def delete_google(user: CurrentUser = Depends(get_current_user)) -> None:
    if user.is_api_key:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Not available via API key.")
    disconnect(user)
