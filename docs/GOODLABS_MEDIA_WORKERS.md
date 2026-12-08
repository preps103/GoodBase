# GoodLabs managed media workers

Motion Canvas and browser avatar capture work without managed GPU services.
Managed AI video uses the GoodMotion worker in
`deploy/goodspeech-video/compose.yaml`. It requires an NVIDIA host with CUDA
available to its container runtime. Run it on your own GPU host or on an
instance you control. Use a private network or authenticated tunnel between
GoodBase and the worker. Keep the worker bearer token in server settings.

Set `GOODMOTION_VIDEO_URL`, `GOODMOTION_VIDEO_TOKEN`, and a separate
`GOODMOTION_JOB_SIGNING_SECRET` in GoodBase's protected environment. Set the same
video token on the worker. For a compatible avatar worker use
`GOODAVATAR_LIVE_URL` and `GOODAVATAR_LIVE_TOKEN`. Keep each worker token
separate and at least 32 characters long.

With the worker settings loaded, run:

```sh
node scripts/check-goodlabs-media-workers.js video avatars
```

Pass only the worker names required for that rollout. Run the check from the
GoodBase network and confirm a signed-in video or avatar render completes
before offering managed generation. The readiness probe makes no GPU jobs.

This is the operator setup for GoodLabs-managed inference. A customer account
connection requires its own per-account credential storage and routing.
