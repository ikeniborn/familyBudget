"""Verify an owner dispatch against a protected production merge and test attestation."""

import json
from pathlib import Path
import subprocess
import sys
from urllib.request import Request, urlopen

# The installed copy puts the reviewed verifier beside this file.
if not Path(__file__).with_name("release_metadata.py").is_file():
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "minipc-test"))

from release_metadata import REPOSITORY, ancestor, git, git_files, sha, verified_release

OWNER = REPOSITORY.split("/")[0]
WORKFLOW = ".github/workflows/deploy-prod.yml"
LATEST = "actions/workflows/deploy-prod.yml/runs?branch=prod&event=workflow_dispatch&per_page=1"
ORIGIN = f"https://github.com/{REPOSITORY}.git"


def github(endpoint):
    url = f"https://api.github.com/repos/{REPOSITORY}/{endpoint}"
    request = Request(url, headers={"Accept": "application/vnd.github+json", "User-Agent": "familybudget-prod"})
    with urlopen(request, timeout=15) as response:
        if response.url != url:
            raise ValueError("Unexpected GitHub redirect")
        return json.load(response)


def latest(api=github):
    runs = api(LATEST)["workflow_runs"]
    if not runs or runs[0]["status"] != "completed":
        return None
    return runs[0]


def fetch_tip(repo):
    """Update only a private bare mirror. Never check out a deployment script."""
    if not repo.exists():
        subprocess.run(["git", "init", "--bare", "-q", str(repo)], check=True)
        git(repo, "remote", "add", "origin", ORIGIN)
        git(repo, "config", "remote.origin.promisor", "true")
        git(repo, "config", "remote.origin.partialclonefilter", "blob:none")
    if git(repo, "rev-parse", "--is-bare-repository") != "true" or git(repo, "remote", "get-url", "origin") != ORIGIN:
        raise ValueError("Invalid production mirror")
    subprocess.run(["git", "-C", str(repo), "fetch", "--quiet", "--no-tags", "--filter=blob:none",
                    "origin", "refs/heads/prod:refs/heads/prod"], check=True, timeout=120)
    return sha(git(repo, "rev-parse", "refs/heads/prod"))


def require_forward(repo, current, candidate):
    if current and (current["prod_sha"] == candidate["prod_sha"] or
                    not ancestor(repo, sha(current["prod_sha"]), sha(candidate["prod_sha"])) or
                    current["metadata_sha"] == candidate["metadata_sha"] or
                    not ancestor(repo, sha(current["metadata_sha"]), sha(candidate["metadata_sha"]))):
        raise ValueError("Not a new forward release")


def approved_release(repo: Path, tip: str, run: dict, api=github) -> dict:
    expected = dict(path=WORKFLOW, head_branch="prod", head_sha=sha(tip), event="workflow_dispatch",
                    status="completed", conclusion="success")
    if (any(run.get(key) != value for key, value in expected.items()) or
            any((run.get(key) or {}).get("login") != OWNER for key in ("actor", "triggering_actor")) or
            any((run.get(key) or {}).get("full_name") != REPOSITORY for key in ("repository", "head_repository")) or
            any(type(run.get(k)) is not int or run[k] < 1 for k in ("id", "run_attempt"))):
        raise ValueError("Invalid production dispatch")

    run_id, attempt = run["id"], run["run_attempt"]
    jobs = api(f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")["jobs"]
    required = dict(name="Authorize production " + tip, status="completed", conclusion="success",
                    run_id=run_id, run_attempt=attempt, head_sha=tip)
    if len(jobs) != 1 or any(jobs[0].get(k) != v for k, v in required.items()):
        raise ValueError("Missing or ambiguous authorization job")

    parents = git(repo, "show", "-s", "--format=%P", tip).split()
    if len(parents) != 2:
        raise ValueError("Expected a release merge")
    prs = [pr for pr in api(f"commits/{tip}/pulls") if pr.get("merge_commit_sha") == tip and pr.get("merged_at")]
    if len(prs) != 1:
        raise ValueError("Missing or ambiguous merged PR")
    for side, branch, revision in (("base", "prod", parents[0]), ("head", "test", parents[1])):
        ref = prs[0][side]
        if (ref["ref"] != branch or ref["sha"] != revision or
                (ref.get("repo") or {}).get("full_name") != REPOSITORY):
            raise ValueError("Unexpected PR history")

    def build_api(endpoint):
        data = api(endpoint)
        if "/jobs?" in endpoint and not any(
            job["name"] == "security-scan" and job["conclusion"] == "success" for job in data["jobs"]
        ):
            raise ValueError("Missing test security scan")
        return data

    release = verified_release(repo, parents[1], api=build_api)
    if not release or git_files(repo, tip) != git_files(repo, parents[1]):
        raise ValueError("Unverified production release")
    return dict(release, prod_sha=tip, approval_run=run_id, approval_attempt=attempt)
