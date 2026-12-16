"""Serve the newsroom and check its sources at the scheduled local hours."""
import argparse
import fcntl
import json
import os
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock, Thread
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from article_worker import DRAFTS
from sources import GROUPS, collect
import admin_cards
import card_news
import draft_media
import planning

ROOT = Path(__file__).resolve().parent
PUBLIC_ROOT = ROOT.parent / "newsroom-public"
SEOUL = ZoneInfo("Asia/Seoul")
DRAFT_EDIT_LOCK = Lock()
ASSETS = {
    "/assets/seoul-skating.png": "image/png",
    "/assets/bookk.css": "text/css; charset=utf-8",
    "/assets/BookkMyungjo-Lt.woff2": "font/woff2",
    "/assets/BookkMyungjo-Bd.woff2": "font/woff2",
}
INSTALL_ASSETS = {
    "/install.html": "text/html; charset=utf-8",
    "/images/install-qr.png": "image/png",
    "/images/app-icon-192.png": "image/png",
}


def next_check(now):
    local = now.astimezone(SEOUL)
    hour = local.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
    if hour.hour < 9:
        return hour.replace(hour=9)
    if hour.hour > 21:
        return (hour + timedelta(days=1)).replace(hour=9)
    return hour


def read_state(folder):
    try:
        return json.loads((folder / "state.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"groups": {}}


def read_log(folder):
    try:
        with (folder / "new-items.jsonl").open(encoding="utf-8") as stream:
            return [json.loads(line) for line in stream if line.strip()]
    except FileNotFoundError:
        return []


def record(folder, results):
    state = read_state(folder)
    logged = {(row["source"], row["url"]) for row in read_log(folder)}
    new = []
    for group, sources in results.items():
        group_state = state["groups"].setdefault(group, {})
        for name, result in sources.items():
            source = group_state.setdefault(name, {})
            source.update({key: value for key, value in result.items() if key != "items"})
            if result["status"] != "확인 완료":
                continue
            source.pop("error", None)
            previous = set(source.get("seen", []))
            for entry in result["items"]:
                url = entry["url"]
                if "seen" in source and url not in previous and (name, url) not in logged:
                    new.append({**entry, "source": name, "group": group})
                    logged.add((name, url))
                previous.add(url)
            source["seen"] = sorted(previous)
            source["items"] = result["items"]
            source["lastSuccessAt"] = datetime.now(timezone.utc).isoformat()
    with (folder / "new-items.jsonl").open("a", encoding="utf-8") as stream:
        for entry in new:
            stream.write(json.dumps(entry, ensure_ascii=False) + "\n")
        stream.flush()
        os.fsync(stream.fileno())
    state["lastRun"] = datetime.now(timezone.utc).isoformat()
    state["lastNewCount"] = len(new)
    temporary = folder / "state.tmp"
    temporary.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(folder / "state.json")
    return state


def run_check():
    with (ROOT / ".check.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with ThreadPoolExecutor(max_workers=10) as pool:
            jobs = {
                group: {name: (url, pool.submit(collect, reader)) for name, (url, reader) in sources.items()}
                for group, sources in GROUPS.items()
            }
            results = {
                group: {name: {**job.result(), "url": url} for name, (url, job) in sources.items()}
                for group, sources in jobs.items()
            }
        with (ROOT / ".record.lock").open("a") as snapshot_lock:
            fcntl.flock(snapshot_lock, fcntl.LOCK_EX)
            state = record(ROOT, results)
        counts = {name: len(source.get("items", [])) if source["status"] == "확인 완료" else source["error"]
                  for group in state["groups"].values() for name, source in group.items()}
        print(json.dumps({"checked": counts, "new": state["lastNewCount"]}, ensure_ascii=False), flush=True)


def scheduler():
    from time import sleep

    if not (ROOT / "state.json").exists():
        safe_check()
    due = next_check(datetime.now(SEOUL))
    while True:
        remaining = due.timestamp() - datetime.now(SEOUL).timestamp()
        if remaining > 0:
            sleep(min(remaining, 30))
            continue
        if remaining > -3600:
            safe_check()
        due = next_check(datetime.now(SEOUL))


def safe_check():
    try:
        run_check()
    except (OSError, ValueError) as error:
        print(f"취재 기록 저장 실패: {error}", flush=True)


class Newsroom(BaseHTTPRequestHandler):
    def do_POST(self):
        path = urlsplit(self.path).path
        if admin_cards.dispatch(self, path):
            return
        if path != "/api/planning":
            self.send_error(404)
            return
        if not admin_cards.require_session(self):
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if self.headers.get_content_type() != "application/json" or not 0 < size <= 4096:
                raise ValueError("요청 형식이 올바르지 않습니다.")
            request = json.loads(self.rfile.read(size))
            self.json_response(planning.enqueue(request["id"]), status=202)
        except FileNotFoundError:
            self.json_response({"error": "초안을 찾을 수 없습니다."}, status=404)
        except (ValueError, KeyError, TypeError):
            self.json_response({"error": "초안 번호와 기획 방향을 확인해 주세요."}, status=400)

    def do_PUT(self):
        prefix = "/api/drafts/"
        path = urlsplit(self.path).path
        if admin_cards.dispatch(self, path):
            return
        if path == card_news.API:
            if admin_cards.require_session(self):
                self.save_card_news()
            return
        draft_id = path.removeprefix(prefix)
        if not path.startswith(prefix) or not planning.ID.fullmatch(draft_id):
            self.json_response({"error": "초안을 찾을 수 없습니다."}, status=404)
            return
        if not admin_cards.require_session(self):
            return
        try:
            request, uploads = draft_media.read_edit(self.headers, self.rfile)
            title, paragraphs, revision = request["title"], request["paragraphs"], request["revision"]
            if (not isinstance(title, str) or not title.strip() or not isinstance(paragraphs, list)
                    or not paragraphs or any(not isinstance(text, str) or not text.strip() for text in paragraphs)
                    or type(revision) is not int or revision < 0):
                raise ValueError("제목과 본문을 입력해 주세요.")
            title = title.strip()
            paragraphs = [text.strip() for text in paragraphs]
            remove = request.get("removeMedia", [])
            if not isinstance(remove, list) or any(slot not in ("photo", "video") for slot in remove):
                raise ValueError("삭제할 첨부 파일을 확인해 주세요.")
            youtube = draft_media.parse_youtube(request["youtube"]) if "youtube" in request else None
        except (json.JSONDecodeError, KeyError, TypeError):
            self.json_response({"error": "제목과 본문을 입력해 주세요."}, status=400)
            return
        except ValueError as error:
            self.json_response({"error": str(error) or "편집 내용을 확인해 주세요."}, status=400)
            return

        folder = draft_media.MEDIA_DIR / draft_id
        created = []
        obsolete = []
        try:
            with DRAFT_EDIT_LOCK:
                draft_path = DRAFTS / f"{draft_id}.json"
                draft = planning.load(draft_path)
                current_revision = draft.get("revision", 0)
                previous_media = draft.get("media", {})
                media = {slot: item for slot, item in previous_media.items() if slot not in remove}
                if "youtube" in request:
                    if youtube:
                        media["youtube"] = youtube
                    else:
                        media.pop("youtube", None)
                unchanged = (draft["title"] == title and draft["paragraphs"] == paragraphs
                             and media == previous_media and not uploads)
                if revision == current_revision and not unchanged:
                    for slot, upload in uploads.items():
                        media[slot] = draft_media.store_upload(folder, upload, created)
                    for slot in draft_media.UPLOAD_LIMITS:
                        filename = previous_media.get(slot, {}).get("file", "")
                        if draft_media.MEDIA_FILE.fullmatch(filename) and filename != media.get(slot, {}).get("file"):
                            obsolete.append(folder / filename)
                    draft.update(title=title, paragraphs=paragraphs, media=media, revision=current_revision + 1)
                    planning.write_json(draft_path, draft)
        except FileNotFoundError:
            self.remove_media(created)
            self.json_response({"error": "초안을 찾을 수 없습니다."}, status=404)
            return
        except (OSError, ValueError, KeyError):
            self.remove_media(created)
            self.json_response({"error": "초안을 저장하지 못했습니다. 다시 시도해 주세요."}, status=503)
            return

        if revision != current_revision and not unchanged:
            self.json_response({"error": "다른 화면에서 초안이 수정되었습니다. 편집을 취소한 뒤 다시 열어 주세요."}, status=409)
        else:
            self.remove_media(obsolete)
            self.json_response({**draft, "id": draft_id})

    def save_card_news(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 160_000 or self.headers.get_content_type() != "application/json":
                raise ValueError()
            revision = card_news.save(json.loads(self.rfile.read(length)))
        except (ValueError, KeyError, TypeError):
            self.json_response({"error": "글자 상자의 문구와 배치를 확인해 주세요."}, status=400)
            return
        except OSError:
            self.json_response({"error": "파일에 저장하지 못했습니다. 다시 시도해 주세요."}, status=503)
            return
        if revision is None:
            self.json_response({"error": "다른 화면에서 먼저 저장했습니다. 작업을 복사해 둔 뒤 새로고침해 주세요."}, status=409)
            return
        self.json_response({"revision": revision})

    def remove_media(self, paths):
        for path in paths:
            try:
                path.unlink(missing_ok=True)
            except OSError as error:
                self.log_error("첨부 파일 정리 실패: %s", error)

    def serve_draft_media(self, path, *, head_only=False):
        parts = path.split("/")
        if (len(parts) != 4 or parts[1] != "draft-media" or not planning.ID.fullmatch(parts[2])
                or not draft_media.MEDIA_FILE.fullmatch(parts[3])):
            self.send_error(404)
            return
        if not admin_cards.require_session(self):
            return
        _, _, draft_id, filename = parts
        try:
            draft = planning.load(DRAFTS / f"{draft_id}.json")
            media = draft.get("media", {})
            if not any(media.get(slot, {}).get("file") == filename for slot in draft_media.UPLOAD_LIMITS):
                self.send_error(404)
                return
            stream = (draft_media.MEDIA_DIR / draft_id / filename).open("rb")
        except FileNotFoundError:
            self.send_error(404)
            return
        except (OSError, ValueError):
            self.send_error(503)
            return
        with stream:
            size = os.fstat(stream.fileno()).st_size
            start, end = 0, size - 1
            byte_range = self.headers.get("Range")
            if byte_range:
                match = re.fullmatch(r"bytes=(\d{0,18})-(\d{0,18})", byte_range)
                if match and any(match.groups()):
                    first, last = match.groups()
                    if first:
                        start = int(first)
                        end = min(end, int(last)) if last else end
                    else:
                        start = size - min(size, int(last))
                if not match or not any(match.groups()) or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
            length = end - start + 1
            extension = Path(filename).suffix
            self.send_response(206 if byte_range else 200)
            self.send_header("Content-Type", draft_media.MEDIA_TYPES[extension])
            self.send_header("Content-Length", str(length))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if byte_range:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            if not head_only:
                stream.seek(start)
                try:
                    while length > 0 and (chunk := stream.read(min(length, 64 * 1024))):
                        self.wfile.write(chunk)
                        length -= len(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    pass

    def do_HEAD(self):
        path = urlsplit(self.path).path
        if not admin_cards.dispatch(self, path):
            self.serve_draft_media(path, head_only=True)

    def do_DELETE(self):
        if not admin_cards.dispatch(self, urlsplit(self.path).path):
            self.send_error(404)

    def json_response(self, data, status=200):
        self.respond("application/json; charset=utf-8", json.dumps(data, ensure_ascii=False).encode(), status)

    def do_GET(self):
        path = urlsplit(self.path).path
        if admin_cards.dispatch(self, path):
            return
        if path in ("/", "/index.html"):
            self.respond("text/html; charset=utf-8", (ROOT / "index.html").read_bytes())
        elif path == card_news.API:
            self.json_response(card_news.read())
        elif path == card_news.URL.rstrip("/"):
            self.send_response(302)
            self.send_header("Location", card_news.URL)
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif path.startswith(card_news.URL):
            asset = card_news.ASSETS.get(path.removeprefix(card_news.URL))
            if asset is None:
                self.send_error(404)
            else:
                filename, kind = asset
                self.respond(kind, (card_news.FOLDER / filename).read_bytes())
        elif path in INSTALL_ASSETS:
            self.respond(INSTALL_ASSETS[path], (PUBLIC_ROOT / path.lstrip("/")).read_bytes())
        elif path in ASSETS:
            self.respond(ASSETS[path], (ROOT / "assets" / Path(path).name).read_bytes())
        elif path.startswith("/draft-media/"):
            self.serve_draft_media(path)
        elif path == "/api/planning":
            jobs = planning.get_jobs()
            administrator = admin_cards.authenticated(self)
            self.json_response({"administrator": administrator, "jobs": jobs if administrator else [], "articles": [
                planning.load(planning.ARTICLES / job["id"] / "article.json")
                for job in jobs if job["status"] == "done"
            ]})
        elif path.startswith("/planning-assets/"):
            parts = path.split("/")
            if (len(parts) == 4 and planning.ID.fullmatch(parts[2]) and parts[3] == "chart.svg"):
                image = planning.ARTICLES / parts[2] / parts[3]
                if image.is_file():
                    stylesheet = b'<?xml-stylesheet type="text/css" href="/assets/bookk.css"?>\n'
                    self.respond("image/svg+xml", stylesheet + image.read_bytes())
                    return
            self.send_error(404)
        elif path == "/api/drafts":
            if not admin_cards.require_session(self):
                return
            try:
                drafts = []
                for draft_file in DRAFTS.glob("*.json"):
                    draft = json.loads(draft_file.read_text(encoding="utf-8"))
                    drafts.append({"id": draft_file.stem, **draft})
                drafts.sort(key=lambda draft: draft["createdAt"], reverse=True)
                self.respond("application/json; charset=utf-8", json.dumps(drafts, ensure_ascii=False).encode())
            except (OSError, ValueError, KeyError):
                self.send_error(503, "Draft data unavailable")
        elif path == "/api/status":
            try:
                with (ROOT / ".record.lock").open("a") as snapshot_lock:
                    fcntl.flock(snapshot_lock, fcntl.LOCK_SH)
                    state = read_state(ROOT)
                    live_items = [row for row in read_log(ROOT) if row.get("practice") is not True]
                    state["newItems"] = live_items[-50:][::-1]
                state["nextRun"] = next_check(datetime.now(SEOUL)).isoformat()
                state["administrator"] = admin_cards.authenticated(self)
                if state["administrator"]:
                    for sources in state["groups"].values():
                        for source in sources.values():
                            source.pop("seen", None)
                else:
                    state["groups"] = {}
                self.respond("application/json; charset=utf-8",
                             json.dumps(state, ensure_ascii=False).encode())
            except (OSError, ValueError):
                self.send_error(503, "Reporting data unavailable")
        else:
            self.send_error(404)

    def respond(self, kind, body, status=200):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--with-article-worker", action="store_true")
    args = parser.parse_args()
    if args.once:
        run_check()
    else:
        with ThreadingHTTPServer(("0.0.0.0", 8080), Newsroom) as server:
            Thread(target=scheduler, daemon=True).start()
            if args.with_article_worker:
                from article_worker import watch
                Thread(target=watch, daemon=True).start()
                Thread(target=planning.work, daemon=True).start()
            server.serve_forever()
