"""Private GoodBase-compatible SadTalker worker. No uploads outside this process."""
import hmac
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MIB = 1024 * 1024
PORTRAIT_MAX, AUDIO_MAX, BODY_MAX, OUTPUT_MAX = 10*MIB, 25*MIB, 36*MIB, 80*MIB
WATERMARK = "AI avatar · GoodSpeech"
AUDIO_FORMATS = {"audio/wav": {"wav"}, "audio/x-wav": {"wav"}, "audio/mpeg": {"mp3"},
                 "audio/webm": {"webm", "matroska"}, "audio/mp4": {"mp4", "mov", "m4a"}}
PORTRAITS = {"image/png": ("png", b"\x89PNG\r\n\x1a\n"), "image/jpeg": ("mjpeg", b"\xff\xd8\xff"),
             "image/webp": ("webp", b"RIFF")}


class Rejected(Exception):
    def __init__(self, code, message):
        self.code, self.message = code, message


def parse_form(content_type, body):
    try:
        if len(content_type) > 256 or not re.fullmatch(r'multipart/form-data;\s*boundary=(?:"[\w.-]{1,70}"|[\w.-]{1,70})', content_type, re.I):
            raise ValueError()
        message = BytesParser(policy=policy.default).parsebytes(b"Content-Type: " + content_type.encode("ascii") + b"\r\n\r\n" + body)
        if not message.is_multipart() or message.defects:
            raise ValueError()
        form = {}
        for part in message.iter_parts():
            if part.is_multipart() or part.defects or part.get_content_disposition() != "form-data" or part.get("Content-Transfer-Encoding"):
                raise ValueError()
            name = part.get_param("name", header="content-disposition")
            if name not in {"portrait", "audio", "name", "consent", "watermark", "output_format"} or name in form:
                raise ValueError()
            data = part.get_payload(decode=True)
            if not data:
                raise ValueError()
            if name in {"portrait", "audio"}:
                if len(data) > (PORTRAIT_MAX if name == "portrait" else AUDIO_MAX):
                    raise Rejected(413, "Avatar input exceeds its file size limit.")
                form[name] = part.get_content_type(), data
            else:
                if len(data) > 320:
                    raise ValueError()
                form[name] = data.decode("utf-8")
        if not {"portrait", "audio", "consent", "watermark", "output_format"} <= form.keys():
            raise ValueError()
    except (ValueError, UnicodeError, TypeError):
        raise Rejected(400, "Send the expected multipart avatar inputs.") from None
    if form["consent"] != "self":
        raise Rejected(422, "Avatar consent is required.")
    if form["watermark"] != WATERMARK or form["output_format"] != "mp4":
        raise Rejected(422, "Only watermarked MP4 avatar output is supported.")
    portrait_type, portrait = form["portrait"]
    audio_type, audio = form["audio"]
    shape = PORTRAITS.get(portrait_type)
    signature_matches = {
        "audio/wav": audio[:4] == b"RIFF" and audio[8:12] == b"WAVE",
        "audio/x-wav": audio[:4] == b"RIFF" and audio[8:12] == b"WAVE",
        "audio/webm": audio.startswith(b"\x1a\x45\xdf\xa3"),
        "audio/mp4": audio[4:8] == b"ftyp",
        "audio/mpeg": audio.startswith(b"ID3") or len(audio) >= 2 and audio[0] == 255 and audio[1] & 224 == 224,
    }
    if not shape or not portrait.startswith(shape[1]) or (portrait_type == "image/webp" and portrait[8:12] != b"WEBP") or not signature_matches.get(audio_type):
        raise Rejected(415, "Unsupported avatar portrait or audio.")
    return portrait_type, portrait, audio_type, audio


def command(args, seconds, cwd=None, capture=False):
    # Never persist subprocess diagnostics: decoder errors can carry user metadata.
    child_env = {key: os.environ[key] for key in (
        "PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "LD_LIBRARY_PATH", "CUDA_VISIBLE_DEVICES", "XDG_CACHE_HOME"
    ) if key in os.environ}
    child_env.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_IMPLICIT_TOKEN="1")
    with tempfile.TemporaryFile() as output:
        with subprocess.Popen(args, cwd=cwd, stdin=subprocess.DEVNULL, stdout=output if capture else subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, start_new_session=True, env=child_env) as child:
            try:
                if child.wait(timeout=seconds) != 0:
                    raise RuntimeError("engine failed")
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()
                raise RuntimeError("engine timed out") from None
        if capture:
            output.seek(0)
            data = output.read(65537)
            if len(data) > 65536:
                raise RuntimeError("unexpected engine response")
            return data


class Renderer:
    def __init__(self, source, python, checkpoints):
        self.source, self.python, self.checkpoints = source, python, checkpoints
        self.ffmpeg, self.ffprobe = shutil.which("ffmpeg"), shutil.which("ffprobe")
        self._ready = False

    def initialize(self):
        if not self.ffmpeg or not self.ffprobe or not (self.source / "inference.py").is_file():
            return
        if not all((self.checkpoints / p).is_file() for p in (
            "SadTalker_V0.0.2_256.safetensors", "mapping_00229-model.pth.tar"
        )):
            return
        try:
            command([str(self.python), "-c", "import torch; assert torch.cuda.is_available()"], 35)
            filters = command([self.ffmpeg, "-hide_banner", "-filters"], 5, capture=True)
            self._ready = b"drawtext" in filters
        except (RuntimeError, OSError):
            self._ready = False

    def ready(self):
        return self._ready

    def probe(self, file):
        return json.loads(command([self.ffprobe, "-v", "error", "-protocol_whitelist", "file", "-show_entries",
                                   "format=format_name,duration:stream=codec_name,codec_type,width,height",
                                   "-of", "json", str(file)], 12, capture=True))

    def render(self, inputs, folder):
        portrait_type, portrait, audio_type, audio = inputs
        raw_picture, raw_sound = folder/"source.image", folder/"source.audio"
        raw_picture.write_bytes(portrait)
        raw_sound.write_bytes(audio)
        picture, narration = folder/"portrait.png", folder/"narration.wav"
        try:
            p = self.probe(raw_picture)["streams"]
            if len(p) != 1 or p[0]["codec_name"] != PORTRAITS[portrait_type][0] or not (32 <= p[0]["width"] <= 4096 and 32 <= p[0]["height"] <= 4096):
                raise ValueError()
            a = self.probe(raw_sound)
            formats = set(a["format"]["format_name"].split(","))
            dur = float(a["format"]["duration"])
            if (not formats & AUDIO_FORMATS[audio_type] or len(a["streams"]) != 1 or a["streams"][0]["codec_type"] != "audio"
                    or not math.isfinite(dur) or not 0.3 <= dur <= 60):
                raise ValueError()
        except (RuntimeError, OSError, KeyError, ValueError, TypeError):
            raise Rejected(422, "Use one portrait image and 0.3–60 seconds of audio.") from None
        decode = [self.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "file"]
        command([*decode, "-i", str(raw_picture), "-map", "0:v:0", "-frames:v", "1", "-vf",
                 "scale=1024:1024:force_original_aspect_ratio=decrease", str(picture)], 15)
        command([*decode, "-i", str(raw_sound), "-map", "0:a:0", "-t", "60", "-ac", "1", "-ar", "16000",
                 "-c:a", "pcm_s16le", str(narration)], 20)
        scratch, output = folder/"engine", folder/"avatar.mp4"
        scratch.mkdir()
        command([str(self.python), "inference.py", "--source_image", str(picture), "--driven_audio", str(narration),
                 "--checkpoint_dir", str(self.checkpoints), "--result_dir", str(scratch),
                 "--size", "256", "--batch_size", "1"], 480, cwd=self.source)
        candidates = list(scratch.glob("*.mp4"))
        if len(candidates) != 1 or candidates[0].is_symlink() or not candidates[0].is_file() or candidates[0].stat().st_size > OUTPUT_MAX:
            raise RuntimeError("unexpected engine output")
        command([*decode, "-i", str(candidates[0]), "-i", str(narration), "-map", "0:v:0", "-map", "1:a:0", "-map_metadata", "-1",
                 "-vf", "drawtext=text='AI avatar - GoodSpeech':fontcolor=white:fontsize=16:x=10:y=h-th-10:box=1:boxcolor=black@0.75",
                 "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-movflags", "+faststart",
                 "-fs", str(OUTPUT_MAX), str(output)], 25)
        verified = self.probe(output)
        stamps = {s.get("codec_type"): s.get("codec_name") for s in verified["streams"]}
        if stamps != {"video": "h264", "audio": "aac"} or abs(float(verified["format"]["duration"])-dur) > 1.25:
            raise RuntimeError("unusable avatar output")
        return output


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, token, renderer):
        if len(token) < 32 or not token.isascii():
            raise ValueError("Set a private shared worker token of at least 32 ASCII characters.")
        self.token, self.renderer = token.encode(), renderer
        self.render_slot = threading.BoundedSemaphore(1)
        self.connections = threading.BoundedSemaphore(8)
        super().__init__(address, Handler)

    def process_request(self, request, address):
        if not self.connections.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except Exception:
            self.connections.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.connections.release()

    def handle_error(self, request, address):
        pass


class Handler(BaseHTTPRequestHandler):
    timeout = 20

    def log_message(self, *args):
        pass

    def reply(self, code, fields):
        payload = json.dumps(fields).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(payload)

    def authorize(self):
        auth = self.headers.get("Authorization", "")
        if self.headers.get("X-GoodBase-Service") != "GoodSpeech" or not hmac.compare_digest(auth.encode(), b"Bearer " + self.server.token):
            self.reply(401, {"message": "Unauthorized."})
            return False
        return True

    def do_GET(self):
        if not self.authorize():
            return
        if self.path != "/health/ready":
            self.reply(404, {"message": "Not found."})
        elif self.server.renderer.ready():
            self.reply(200, {"engine": "sadtalker-cuda", "model": "SadTalker 256", "ready": True})
        else:
            self.reply(503, {"ready": False, "message": "Avatar renderer is not ready."})

    def do_POST(self):
        if not self.authorize():
            return
        if self.path != "/v1/avatar/render":
            self.reply(404, {"message": "Not found."})
            return
        if not self.server.renderer.ready():
            self.reply(503, {"message": "Avatar renderer is not ready."})
            return
        if not self.server.render_slot.acquire(blocking=False):
            self.reply(429, {"message": "Avatar renderer is busy."})
            return
        try:
            try:
                lengths = self.headers.get_all("Content-Length", [])
                if len(lengths) != 1 or not re.fullmatch(r"\d{1,10}", lengths[0]) or self.headers.get("Transfer-Encoding"):
                    raise Rejected(411, "A bounded request length is required.")
                size = int(lengths[0])
                if size <= 0 or size > BODY_MAX:
                    raise Rejected(413, "Avatar request exceeds the size limit.")
                deadline = time.monotonic() + 20
                body = bytearray()
                while len(body) < size:
                    time_left = deadline - time.monotonic()
                    if time_left <= 0:
                        raise Rejected(408, "Avatar upload expired.")
                    self.connection.settimeout(time_left)
                    block = self.rfile.read1(min(65536, size-len(body)))
                    if not block:
                        raise Rejected(400, "Incomplete avatar upload.")
                    body.extend(block)
                data = parse_form(self.headers.get("Content-Type", ""), body)
            except TimeoutError:
                raise Rejected(408, "Avatar upload expired.") from None
            with tempfile.TemporaryDirectory(prefix="goodavatar-") as work:
                output = self.server.renderer.render(data, Path(work))
                length = output.stat().st_size
                with output.open("rb") as file:
                    if length < 32 or length > OUTPUT_MAX or file.read(12)[4:8] != b"ftyp":
                        raise RuntimeError("invalid MP4")
                    file.seek(0)
                    self.connection.settimeout(20)
                    self.send_response(200)
                    self.send_header("Content-Type", "video/mp4")
                    self.send_header("Content-Length", str(length))
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("X-Content-Type-Options", "nosniff")
                    self.end_headers()
                    try:
                        shutil.copyfileobj(file, self.wfile, length=128*1024)
                    except (BrokenPipeError, ConnectionResetError, TimeoutError):
                        pass
        except Rejected as error:
            self.reply(error.code, {"message": error.message})
        except (OSError, RuntimeError, ValueError, KeyError):
            self.reply(502, {"message": "The local model could not render this performance."})
        finally:
            self.server.render_slot.release()


if __name__ == "__main__":
    if sys.platform != "linux":
        sys.exit("Use a private Linux NVIDIA host for this CUDA worker.")
    os.umask(0o077)
    source = Path(os.environ["GOODAVATAR_SADTALKER_ROOT"]).resolve()
    python = Path(os.environ["GOODAVATAR_SADTALKER_PYTHON"]).absolute()  # preserve venv launcher symlink
    checkpoints = Path(os.environ["GOODAVATAR_SADTALKER_CHECKPOINTS"]).resolve()
    token = os.environ["GOODAVATAR_LIVE_TOKEN"]
    renderer = Renderer(source, python, checkpoints)
    renderer.initialize()
    with Server(("127.0.0.1", int(os.environ.get("GOODAVATAR_PORT", "8319"))), token, renderer) as server:
        server.serve_forever()
