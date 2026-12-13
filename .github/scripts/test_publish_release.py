"""Offline regression tests: no real GitHub or registry writes."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("publisher", Path(__file__).with_name("publish-release.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
REV = "a" * 40
TAG = "v3.1.1"
MANIFEST = {
    "schema_version": 1, "repository": module.REPOSITORY, "tag": TAG,
    "version": TAG[1:], "revision": REV, "run_id": "1", "run_attempt": "1",
    "platforms": ["linux/amd64", "linux/arm64"],
    "images": {c: {"repository": module.IMAGE_REPOS[c], "digest": "sha256:" + x * 64}
               for c, x in (("backend", "b"), ("frontend", "c"))},
}


class DraftAPI(module.GitHub):
    def __init__(self, lost=False, wrong_revision=False):
        self.posts = 0
        self.list_calls = 0
        self.get_calls = 0
        self.lost = lost
        self.value = {"id": 42, "tag_name": TAG, "draft": True,
                      "prerelease": False, "target_commitish": "d" * 40 if wrong_revision else REV}

    def by_tag(self, tag):
        self.list_calls += 1
        return self.value if self.posts and self.list_calls > 2 else None

    def api(self, path, method="GET", payload=None):
        assert method == "POST"
        self.posts += 1
        if self.lost:
            raise module.ReleaseError("lost response")
        return self.value

    def release(self, release_id):
        self.get_calls += 1
        if self.get_calls == 1:
            raise module.NotFound("not visible yet")
        assert release_id == 42
        return self.value


class FakeGitHub:
    def __init__(self):
        self.records = {}
        self.assets = {}
        self.current = None
        self.published = 0

    def latest(self):
        return self.records[self.current] if self.current is not None else None

    def releases(self):
        return list(self.records.values())

    def by_tag(self, tag):
        return next((r for r in self.releases() if r["tag_name"] == tag), None)

    def release(self, release_id):
        return self.records[release_id]

    def draft(self, tag, revision, body):
        if self.by_tag(tag):
            return self.by_tag(tag)
        i = len(self.records) + 1
        r = {"id": i, "tag_name": tag, "draft": True, "prerelease": False,
             "target_commitish": revision}
        self.records[i] = r
        return r

    def tag_revision(self, tag):
        assert tag == TAG
        return REV

    def check_main_ancestor(self, revision):
        assert revision == REV

    def asset(self, release, name):
        return self.assets.get((release["id"], name))

    def upload(self, release, name, data):
        assert self.release(release["id"])["draft"]
        key = release["id"], name
        assert self.assets.get(key, data) == data
        self.assets[key] = data

    def publish(self, release_id):
        self.published += 1
        self.records[release_id]["draft"] = False
        self.current = release_id

    def select_latest(self, release_id):
        assert not self.records[release_id]["draft"]
        self.current = release_id


class FakeRegistry:
    def __init__(self, fail_once=False):
        self.tags = {}
        self.fail_once = fail_once
        self.writes = 0

    def digest(self, repository, tag):
        return self.tags.get((repository, tag))

    def verify_images(self, manifest):
        assert manifest == MANIFEST

    def promote(self, repository, tag, digest):
        self.writes += 1
        self.tags[repository, tag] = digest
        if self.fail_once and self.writes == 3:
            raise module.ReleaseError("interrupted after third write")


class ReleaseTests(unittest.TestCase):
    @patch.object(module.time, "sleep")
    def test_draft_id_not_stale_listing(self, sleep):
        gh = DraftAPI()
        self.assertEqual(gh.draft(TAG, REV, "body")["id"], 42)
        self.assertEqual(gh.posts, 1)
        self.assertEqual(gh.list_calls, 1)
        self.assertEqual(gh.get_calls, 2)

    @patch.object(module.time, "sleep")
    def test_lost_post_response_reconciles_without_second_post(self, sleep):
        gh = DraftAPI(lost=True)
        self.assertEqual(gh.draft(TAG, REV, "body")["id"], 42)
        self.assertEqual(gh.posts, 1)

    @patch.object(module.time, "sleep")
    def test_existing_wrong_draft_rejected(self, sleep):
        gh = DraftAPI(wrong_revision=True)
        gh.posts = 1
        gh.list_calls = 3
        with self.assertRaisesRegex(module.ReleaseError, "different identity"):
            gh.draft(TAG, REV, "body")
        self.assertEqual(gh.posts, 1)

    def test_first_release_snapshot_and_journal_roundtrip(self):
        gh, reg = FakeGitHub(), FakeRegistry()
        pub = module.Publisher(gh, reg)
        target = gh.draft(TAG, REV, "")
        control = gh.draft("publish-journal-1-1", REV, "")
        journal = pub.snapshot(MANIFEST, "publish", control, target)
        self.assertIsNone(journal["before_latest"])
        self.assertTrue(all(c["before"] is None for c in journal["changes"]))
        gh.upload(control, module.JOURNAL_NAME, module.canonical(journal))
        self.assertEqual(pub.read_journal(control), journal)

    def test_first_release_refuses_conflicting_tag(self):
        gh, reg = FakeGitHub(), FakeRegistry()
        reg.tags[module.IMAGE_REPOS["backend"], "latest"] = "sha256:" + "d" * 64
        pub = module.Publisher(gh, reg)
        with self.assertRaisesRegex(module.ReleaseError, "First release must not overwrite"):
            pub.snapshot(MANIFEST, "publish", gh.draft("journal", REV, ""), gh.draft(TAG, REV, ""))
        self.assertEqual(reg.writes, 0)

    def test_existing_baseline_still_requires_both_latest_images(self):
        gh, reg = FakeGitHub(), FakeRegistry()
        old = gh.draft("v3.1.0", REV, "")
        gh.publish(old["id"])
        pub = module.Publisher(gh, reg)
        with self.assertRaisesRegex(module.ReleaseError, "Both current latest"):
            pub.snapshot(MANIFEST, "publish", gh.draft("journal", REV, ""), gh.draft(TAG, REV, ""))

    @patch.dict(module.os.environ, {"GITHUB_RUN_ID": "1", "GITHUB_RUN_ATTEMPT": "1"})
    def test_first_publish_and_interrupted_forward_recovery(self):
        for fail in (False, True):
            with self.subTest(fail=fail), tempfile.TemporaryDirectory() as tmp:
                gh, reg = FakeGitHub(), FakeRegistry(fail_once=fail)
                for name in module.SBOM_NAMES:
                    Path(tmp, name).write_text(json.dumps({"bomFormat": "CycloneDX"}))
                pub = module.Publisher(gh, reg)
                result = pub.publish(MANIFEST, tmp)
                self.assertEqual(result, {"status": "published", "tag": TAG})
                self.assertEqual(gh.published, 1)
                self.assertEqual(gh.latest()["tag_name"], TAG)
                control = gh.by_tag("publish-journal-1-1")
                journal = pub.read_journal(control)
                self.assertIsNone(journal["before_latest"])
                self.assertTrue(pub.all_after(journal))
                self.assertTrue(pub.is_resolved(control, journal))


if __name__ == "__main__":
    unittest.main()
