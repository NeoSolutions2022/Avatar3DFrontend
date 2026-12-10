from __future__ import annotations

import os
import shutil
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch


TEST_DATA_DIR = Path(tempfile.mkdtemp(prefix="avatar3d-api-test-"))
PLATFORM_ROOT = Path(__file__).resolve().parents[1]
os.environ["AVATAR3D_DATA_DIR"] = str(TEST_DATA_DIR)
os.environ["AVATAR3D_FRONTEND_DIR"] = str(PLATFORM_ROOT / "frontend")
os.environ["AVATAR3D_WEBGL_DIR"] = str(PLATFORM_ROOT / "webgl")
os.environ["NEOTALK_API_KEY"] = "test-key"
os.environ["AVATAR3D_WIDGET_ORIGINS"] = "https://portal.example,http://localhost:3000"

from fastapi.testclient import TestClient  # noqa: E402

from app.main import app, settings as app_settings, storage  # noqa: E402
from app.neotalk import NeoTalkApiError, NeoTalkResponse  # noqa: E402


def first_frame(text: str) -> str:
    result: list[str] = []
    body_headers = 0
    for line in text.splitlines():
        if line.startswith("# Frame:") and line.endswith("- Body Keypoints"):
            body_headers += 1
            if body_headers > 1:
                break
        if body_headers:
            result.append(line)
    return "\n".join(result) + "\n"


class PoseApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        source = (
            PLATFORM_ROOT
            / "webgl"
            / "asuna"
            / "StreamingAssets"
            / "cadeira_legacy_z.pose"
        ).read_text(encoding="utf-8-sig")
        cls.pose_text = first_frame(source)
        cls.client = TestClient(app)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.client.close()
        shutil.rmtree(TEST_DATA_DIR, ignore_errors=True)

    def test_health_and_complete_pose_lifecycle(self) -> None:
        health = self.client.get("/api/v1/health")
        self.assertEqual(health.status_code, 200)
        self.assertEqual(health.json()["status"], "ok")
        self.assertEqual(health.json()["app_version"], "2026.12.09-elia.36")
        self.assertEqual(
            health.json()["pose_pipeline"], "original-payload-pass-through"
        )
        self.assertTrue(health.json()["webgl_ready"])
        self.assertEqual(set(health.json()["avatars"]), {"asuna", "lia", "elia"})

        created = self.client.post(
            "/api/v1/poses/text",
            json={"name": "api-test.pose", "fps": 25, "content": self.pose_text},
        )
        self.assertEqual(created.status_code, 201, created.text)
        payload = created.json()
        self.assertEqual(payload["frame_count"], 1)
        self.assertEqual(payload["fps"], 25)
        self.assertIn("/content", payload["content_url"])
        self.assertTrue(payload["content_url"].startswith("/"))
        self.assertNotIn("://", payload["content_url"])

        pose_id = payload["id"]
        content = self.client.get(f"/api/v1/poses/{pose_id}/content")
        self.assertEqual(content.status_code, 200)
        self.assertEqual(content.text, self.pose_text)
        self.assertFalse(payload["normalized"])

        listed = self.client.get("/api/v1/poses").json()
        self.assertTrue(any(item["id"] == pose_id for item in listed["items"]))

        deleted = self.client.delete(f"/api/v1/poses/{pose_id}")
        self.assertEqual(deleted.status_code, 204)
        self.assertEqual(self.client.get(f"/api/v1/poses/{pose_id}").status_code, 404)

    def test_upload_preserves_original_bytes_and_line_endings(self) -> None:
        raw = b"\xef\xbb\xbf" + self.pose_text.replace("\n", "\r\n").encode("utf-8")
        created = self.client.post(
            "/api/v1/poses",
            files={"file": ("exact.pose", raw, "text/plain")},
            data={"fps": "30"},
        )
        self.assertEqual(created.status_code, 201, created.text)
        payload = created.json()
        # Simula um registro antigo cuja copia processada foi alterada. O player
        # deve continuar recebendo o payload original preservado.
        storage.pose_path(payload["id"]).write_bytes(b"intermediate-copy")
        content = self.client.get(payload["content_url"])
        self.assertEqual(content.status_code, 200)
        self.assertEqual(content.content, raw)
        self.assertFalse(payload["normalized"])
        self.client.delete(f"/api/v1/poses/{payload['id']}")

    def test_rejects_invalid_pose(self) -> None:
        response = self.client.post(
            "/api/v1/poses/text",
            json={"name": "invalid.pose", "content": "not a pose"},
        )
        self.assertEqual(response.status_code, 422)

    def test_mvp_page_is_available(self) -> None:
        response = self.client.get("/mvp")
        self.assertEqual(response.status_code, 200)
        self.assertIn("NeoTalk Chat", response.text)
        self.assertIn("v2026.12.09-elia.36", response.text)
        self.assertEqual(response.headers["cache-control"], "no-store")

    def test_widget_page_and_public_config_are_available(self) -> None:
        response = self.client.get("/widget")
        self.assertEqual(response.status_code, 200)
        self.assertIn("NeoTalk Avatar Widget", response.text)
        self.assertIn("v2026.12.09-elia.36", response.text)
        self.assertEqual(
            response.headers["content-security-policy"],
            "frame-ancestors https://portal.example http://localhost:3000",
        )

        config = self.client.get("/api/v1/widget/config")
        self.assertEqual(config.status_code, 200)
        self.assertEqual(config.json()["elia_playback_speed_limits"], {"min": .5, "max": 1.5})
        self.assertEqual(config.json()["elia_presentation_freedom_limits"], {"min": 0, "max": 1})
        self.assertEqual(
            config.json()["allowed_origins"],
            ["https://portal.example", "http://localhost:3000"],
        )
        self.assertEqual(config.json()["max_phrase_length"], 500)
        self.assertEqual(config.json()["avatars"], ["asuna", "lia", "elia"])
        self.assertEqual(config.json()["default_avatar"], "lia")
        self.assertEqual(
            config.json()["app_version"], "2026.12.09-elia.36"
        )
        self.assertEqual(config.headers["cache-control"], "no-store")

        widget_script = self.client.get("/static/widget.js")
        self.assertEqual(widget_script.status_code, 200)
        self.assertIn('case "neotalk:replay"', widget_script.text)
        self.assertIn('capabilities: ["sign", "replay"', widget_script.text)

    def test_widget_elia_playback_override_is_public_numeric_and_not_cached(self) -> None:
        with patch("app.main.settings", replace(app_settings, elia_playback_speed=1.5)):
            config = self.client.get("/api/v1/widget/config")
        self.assertEqual(config.status_code, 200)
        self.assertEqual(config.json()["elia_playback_speed"], 1.5)
        self.assertEqual(config.headers["cache-control"], "no-store")

    def test_widget_export_uses_separate_origin_allowlist(self) -> None:
        with patch("app.main.settings", replace(
            app_settings, widget_origins=("*",), export_origins=("https://platform.example",)
        )):
            config = self.client.get("/api/v1/widget/config")
        self.assertEqual(config.status_code, 200)
        self.assertEqual(config.json()["allowed_origins"], ["*"])
        self.assertEqual(config.json()["export_origins"], ["https://platform.example"])
        self.assertEqual(config.headers["cache-control"], "no-store")

    def test_widget_elia_freedom_override_is_numeric_independent_and_not_cached(self) -> None:
        with patch("app.main.settings", replace(app_settings, elia_playback_speed=1.5, elia_presentation_freedom=.5)):
            config = self.client.get("/api/v1/widget/config")
        self.assertEqual(config.status_code, 200)
        self.assertEqual(config.json()["elia_presentation_freedom"], .5)
        self.assertEqual(config.json()["elia_playback_speed"], 1.5)
        self.assertEqual(config.headers["cache-control"], "no-store")

    def test_webgl_builds_are_compressed_and_cached_by_version(self) -> None:
        build = self.client.get(
            "/webgl/elia/Build/elia.framework.js?build=test",
            headers={"Accept-Encoding": "gzip"},
        )
        self.assertEqual(build.status_code, 200)
        self.assertEqual(build.headers["content-encoding"], "gzip")
        self.assertEqual(
            build.headers["cache-control"],
            "public, max-age=31536000, immutable",
        )

        manifest = self.client.get("/webgl/elia/manifest.json")
        self.assertEqual(manifest.status_code, 200)
        self.assertEqual(manifest.headers["cache-control"], "no-cache")

    def test_widget_open_mode_omits_frame_ancestors_for_sandboxed_previews(self) -> None:
        open_settings = replace(app_settings, widget_origins=("*",))
        with patch("app.main.settings", open_settings):
            response = self.client.get("/widget")

        self.assertEqual(response.status_code, 200)
        self.assertNotIn("content-security-policy", response.headers)
        self.assertEqual(response.headers["cache-control"], "no-cache")

    @patch("app.main.neotalk_client.download_pose")
    @patch("app.main.neotalk_client.task_status")
    @patch("app.main.neotalk_client.submit_phrase")
    def test_mvp_phrase_to_pose_flow(
        self, submit_phrase, task_status, download_pose
    ) -> None:
        task_id = "12345abcde"
        submit_phrase.return_value = NeoTalkResponse(202, {"task_id": task_id})
        task_status.side_effect = [
            NeoTalkResponse(202, {}),
            NeoTalkResponse(
                200,
                {
                    "file_url": "https://storage.example/generated.pose",
                    "palavras_encontradas": ["cadeira.pose"],
                },
            ),
        ]
        download_pose.return_value = self.pose_text.encode("utf-8")

        created = self.client.post(
            "/api/v1/mvp/sign", json={"phrase": "  cadeira  "}
        )
        self.assertEqual(created.status_code, 202, created.text)
        self.assertEqual(created.json()["task_id"], task_id)

        pending = self.client.get(f"/api/v1/mvp/tasks/{task_id}")
        self.assertEqual(pending.status_code, 202, pending.text)

        ready = self.client.get(f"/api/v1/mvp/tasks/{task_id}")
        self.assertEqual(ready.status_code, 200, ready.text)
        payload = ready.json()
        self.assertEqual(payload["status"], "ready")
        self.assertEqual(payload["palavras_encontradas"], ["cadeira.pose"])
        self.assertIn("/content", payload["pose"]["content_url"])

    @patch("app.main.neotalk_client.submit_phrase")
    def test_pose_error_identifies_stage_and_upstream_status(self, submit_phrase) -> None:
        submit_phrase.side_effect = NeoTalkApiError(
            "temporary upstream failure", stage="submit", upstream_status=502
        )
        response = self.client.post("/api/v1/mvp/sign", json={"phrase": "TESTE"})
        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.headers["x-neotalk-failure-stage"], "submit")
        self.assertEqual(response.headers["x-neotalk-upstream-status"], "502")
        self.assertEqual(len(response.headers["x-neotalk-trace-id"]), 12)


if __name__ == "__main__":
    unittest.main()
