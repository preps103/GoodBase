"""TEST ONLY: exercise encoding/transport without claiming a model inference."""
import os
import sys
from pathlib import Path
from worker import Renderer, Server

root = Path(sys.argv[1]).resolve()
# This explicitly substitutes a synthetic two-second clip for SadTalker itself.
(root / "inference.py").write_text("""
from argparse import ArgumentParser
from pathlib import Path
import subprocess
p=ArgumentParser()
for n in ['source_image','driven_audio','checkpoint_dir','result_dir','size','batch_size']:
    p.add_argument('--'+n, required=True)
a=p.parse_args()
subprocess.run(['ffmpeg','-v','error','-nostdin','-f','lavfi','-i','color=c=blue:s=256x256:d=2',
                '-c:v','libx264',str(Path(a.result_dir)/'fixture.mp4')],check=True)
""", encoding="utf8")
r = Renderer(root, Path(sys.executable), root)
class FixtureRenderer(Renderer):
    def ready(self):
        return os.environ.get("FIXTURE_READY") == "1"

with Server(("127.0.0.1", 0), os.environ["GOODAVATAR_LIVE_TOKEN"],
            FixtureRenderer(r.source, r.python, r.checkpoints)) as server:
    print(server.server_address[1], flush=True)
    server.serve_forever()
