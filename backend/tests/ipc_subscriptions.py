# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0


def install(monkeypatch):
    from app.ipc import subscriptions

    def finish(db, **kwargs):
        from app.services.subscription import subscription_service

        return subscription_service.execution_manager.update_execution_status(
            db, skip_notifications=True, **kwargs
        )

    monkeypatch.setattr(subscriptions, "finish", finish)
