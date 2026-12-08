"use strict";

const video = require("../src/services/goodspeech-video.service");
const avatars = require("../src/services/goodspeech-avatar.service");

async function main() {
  const required = new Set(process.argv.slice(2));
  if ([...required].some(name => !["video", "avatars"].includes(name))) {
    throw new Error("Usage: node scripts/check-goodlabs-media-workers.js [video] [avatars]");
  }
  const [videoStatus, avatarStatus] = await Promise.all([video.checkHealth(), avatars.checkHealth()]);
  const workers = { video: videoStatus, avatars: avatarStatus };
  console.log(JSON.stringify(workers, null, 2));
  if ([...required].some(name => !workers[name].ready)) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
