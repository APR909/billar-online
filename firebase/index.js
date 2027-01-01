"use strict";

const { initializeApp } = require("firebase-admin/app");
const { getDatabase } = require("firebase-admin/database");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { cleanRooms } = require("./cleanup");

initializeApp();

exports.cleanupBillarRooms = onSchedule({
  schedule: "every 15 minutes",
  region: "europe-west1",
  maxInstances: 1,
  timeoutSeconds: 540,
}, async () => {
  const removed = await cleanRooms(getDatabase().ref("rooms"));
  console.log(`Removed ${removed} abandoned rooms.`);
});
