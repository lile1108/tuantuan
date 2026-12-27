"""Unit & integration tests for Stage D2 backend.demo_seed."""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from fastapi.testclient import TestClient

from backend.demo_seed import (
    APP_STATIC_DIR,
    HOME_NHB_DIR,
    LOCAL_DIR,
    NOT_VERIFIED_HERE,
    ROLE_DAD,
    ROLE_GRANDMA,
    ROLE_XIAOMAN,
    SIMULATED_MEDIA_NOTICE,
    main,
    offline_demo_checklist,
    run_full_demo_storyline,
    seed_demo_database,
)
from backend.mobile import build as build_mobile


class DemoSeedTests(unittest.TestCase):
    def test_run_full_demo_storyline_passes_all_8_steps_and_is_json_serializable(self) -> None:
        summary = run_full_demo_storyline()

        # Must serialize cleanly to JSON without custom encoders.
        encoded = json.dumps(summary, ensure_ascii=False)
        self.assertIn(SIMULATED_MEDIA_NOTICE, encoded)

        self.assertTrue(summary["all_passed"])
        self.assertEqual(summary["simulated_media_notice"], SIMULATED_MEDIA_NOTICE)
        self.assertEqual(summary["fictional_members"], ["小满", "王奶奶", "爸爸"])
        self.assertEqual(summary["not_verified_here"], list(NOT_VERIFIED_HERE))

        steps = summary["steps"]
        self.assertEqual(len(steps), 8)
        self.assertTrue(all(step["passed"] is True for step in steps))
        step_ids = [step["id"] for step in steps]
        self.assertEqual(
            step_ids,
            [
                "step_1_stage_chat",
                "step_2_hat_create_and_share",
                "step_3_hat_ribbon_and_provenance",
                "step_4_room_feed_and_sound_photo",
                "step_5_time_and_situation_pockets",
                "step_6_challenge_and_cross_era_composite",
                "step_7_glossary_help_and_care",
                "step_8_revocations",
            ],
        )

        # Explicitly separates simulated delivery layers and keeps real WeChat push off.
        delivery = summary["delivery_summary"]
        self.assertEqual(delivery["simulated_ok"], 1)
        self.assertEqual(delivery["channel_accepted"], 1)
        self.assertEqual(delivery["recipient_visible"], 1)
        self.assertFalse(delivery["real_wechat_push_enabled"])

        # Step 8 revocation flags all verified.
        rev_details = steps[-1]["details"]
        self.assertTrue(rev_details["hat_v2_revoked"])
        self.assertTrue(rev_details["hat_equipped_reset"])
        self.assertTrue(rev_details["hat_v1_preserved"])
        self.assertEqual(rev_details["pocket_audio_fetch_after_revoke"], 403)
        self.assertEqual(rev_details["composite_fetch_after_one_side_revoke"], 403)
        self.assertEqual(rev_details["other_side_private_original_intact"], 200)
        self.assertTrue(rev_details["glossary_revoked_immediately"])

    def test_seed_demo_database_populates_pre_revocation_showcase_and_supports_live_revocation(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="nhb-seed-test-") as tmp:
            db_path = Path(tmp) / "showcase.sqlite3"
            info = seed_demo_database(db_path)

            self.assertTrue(info["seeded"])
            self.assertEqual(info["simulated_media_notice"], SIMULATED_MEDIA_NOTICE)
            self.assertEqual(info["fictional_members"], ["小满", "王奶奶", "爸爸"])
            self.assertEqual(info["not_verified_here"], list(NOT_VERIFIED_HERE))
            self.assertTrue(db_path.is_file())
            self.assertTrue(Path(info["media_dir"]).is_dir())

            rev_ids = info["revocation_demo_ids"]

            # Open the seeded DB through mobile.build like a live presenter PWA would.
            client = TestClient(build_mobile(db_path, key=""), headers={"X-NHB": "1"})
            self.addCleanup(client.close)

            # 1. Co-created hat is equipped and provenance cites both 小满 and 王奶奶.
            ask_hat = client.post(
                "/api",
                json={
                    "role": ROLE_XIAOMAN,
                    "action": "talk",
                    "text": "这顶帽子是谁画的？",
                    "event": "live-check-hat-1",
                },
            )
            self.assertEqual(ask_hat.status_code, 200)
            self.assertIn("小满", ask_hat.json()["reply"])
            self.assertIn("王奶奶", ask_hat.json()["reply"])

            # 2. Grandma has an identity-safe sound-photo usage echo waiting in room.
            grandma_room = client.post("/api/room/state", json={"role": ROLE_GRANDMA}).json()
            self.assertEqual(len(grandma_room["feedback"]), 1)
            self.assertNotIn("小满", grandma_room["feedback"][0]["summary"])

            # 3. Unlocked time pocket audio is playable; future pocket stays 403 locked.
            r_audio = client.post(
                "/api/media/fetch",
                json={"role": ROLE_XIAOMAN, "asset_id": rev_ids["time_pocket_asset_id"]},
            )
            self.assertEqual(r_audio.status_code, 200)
            self.assertTrue(r_audio.content.startswith(b"RIFF"))
            r_locked = client.post(
                "/api/pockets/open",
                json={"role": ROLE_XIAOMAN, "pocket_id": rev_ids["locked_pocket_id"]},
            )
            self.assertEqual(r_locked.status_code, 403)

            # 4. Cross-era composite visible to Xiaoman & Grandma, hidden from Dad.
            self.assertEqual(
                client.post(
                    "/api/media/fetch",
                    json={"role": ROLE_XIAOMAN, "asset_id": rev_ids["composite_asset_id"]},
                ).status_code,
                200,
            )
            self.assertEqual(
                client.post(
                    "/api/media/fetch",
                    json={"role": ROLE_DAD, "asset_id": rev_ids["composite_asset_id"]},
                ).status_code,
                403,
            )

            # 5. Live revocations using returned IDs work immediately.
            self.assertEqual(
                client.post(
                    "/api/creations/revoke",
                    json={
                        "role": ROLE_XIAOMAN,
                        "creation_id": rev_ids["creation_id"],
                        "target_role": ROLE_GRANDMA,
                    },
                ).status_code,
                200,
            )
            self.assertEqual(
                client.post(
                    "/api/pockets/revoke",
                    json={"role": ROLE_DAD, "pocket_id": rev_ids["time_pocket_id"]},
                ).status_code,
                200,
            )
            self.assertEqual(
                client.post(
                    "/api/media/fetch",
                    json={"role": ROLE_XIAOMAN, "asset_id": rev_ids["time_pocket_asset_id"]},
                ).status_code,
                403,
            )
            self.assertEqual(
                client.post(
                    "/api/challenges/photo-revoke",
                    json={"role": ROLE_GRANDMA, "photo_id": rev_ids["grandma_photo_id"]},
                ).status_code,
                200,
            )
            self.assertEqual(
                client.post(
                    "/api/media/fetch",
                    json={"role": ROLE_XIAOMAN, "asset_id": rev_ids["composite_asset_id"]},
                ).status_code,
                403,
            )
            self.assertEqual(
                client.post(
                    "/api/media/fetch",
                    json={"role": ROLE_XIAOMAN, "asset_id": rev_ids["xiaoman_photo_asset_id"]},
                ).status_code,
                200,
            )
            self.assertEqual(
                client.post(
                    "/api/glossary/status",
                    json={
                        "role": ROLE_GRANDMA,
                        "term_id": rev_ids["glossary_term_id"],
                        "status": "revoked",
                    },
                ).status_code,
                200,
            )

            # Re-seeding onto an already populated DB must also be refused cleanly.
            with self.assertRaises(ValueError):
                seed_demo_database(db_path)

    def test_refuses_to_touch_local_or_production_paths(self) -> None:
        forbidden_paths = [
            LOCAL_DIR / "pwa-fixture.sqlite3",
            LOCAL_DIR / "new-demo.sqlite3",
            LOCAL_DIR / "nested" / "demo.db",
            HOME_NHB_DIR / "demo.sqlite3",
            APP_STATIC_DIR / "bad.sqlite3",
        ]
        for bad_path in forbidden_paths:
            with self.subTest(path=str(bad_path)):
                with self.assertRaises(ValueError):
                    seed_demo_database(bad_path)
                with self.assertRaises(ValueError):
                    run_full_demo_storyline(bad_path)

    def test_offline_demo_checklist_covers_b1_shell_and_honest_notices(self) -> None:
        checklist = offline_demo_checklist()
        encoded = json.dumps(checklist, ensure_ascii=False)
        self.assertIn(SIMULATED_MEDIA_NOTICE, encoded)
        self.assertIn("nhb_hat_studio_v1", encoded)
        self.assertIn("/hat_studio.js", checklist["cached_shell_assets"])
        self.assertIn("/", checklist["cached_shell_assets"])
        self.assertNotIn("/api", checklist["cached_shell_assets"])
        self.assertFalse(checklist["local_storage_boundaries"]["api_cached_in_sw"])
        self.assertFalse(checklist["local_storage_boundaries"]["media_cached_in_sw"])
        self.assertGreaterEqual(len(checklist["honesty_rules"]), 3)
        self.assertGreaterEqual(len(checklist["steps"]), 4)
        self.assertIn("真实微信送达", checklist["not_verified_offline"])

    def test_cli_ephemeral_seed_and_checklist_exit_cleanly(self) -> None:
        buf_ephemeral = io.StringIO()
        with redirect_stdout(buf_ephemeral):
            rc_eph = main(["--ephemeral"])
        self.assertEqual(rc_eph, 0)
        parsed_eph = json.loads(buf_ephemeral.getvalue())
        self.assertTrue(parsed_eph["all_passed"])
        self.assertEqual(len(parsed_eph["steps"]), 8)

        buf_check = io.StringIO()
        with redirect_stdout(buf_check):
            rc_chk = main(["--checklist"])
        self.assertEqual(rc_chk, 0)
        parsed_chk = json.loads(buf_check.getvalue())
        self.assertEqual(parsed_chk["simulated_media_notice"], SIMULATED_MEDIA_NOTICE)

        with tempfile.TemporaryDirectory(prefix="nhb-cli-seed-") as tmp:
            target = Path(tmp) / "cli_seed.sqlite3"
            buf_seed = io.StringIO()
            with redirect_stdout(buf_seed):
                rc_seed = main(["--seed", str(target)])
            self.assertEqual(rc_seed, 0)
            parsed_seed = json.loads(buf_seed.getvalue())
            self.assertTrue(parsed_seed["seeded"])
            self.assertTrue(target.is_file())


if __name__ == "__main__":
    unittest.main()
