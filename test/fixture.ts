// Builds a FIT activity file in memory for tests.
import { Encoder, Profile } from "@garmin/fitsdk";
import { zipSync } from "fflate";

export const START = new Date("2026-11-01T07:00:00Z");

export function buildFit(seconds = 600): Uint8Array {
  const enc = new Encoder();
  enc.onMesg(Profile.MesgNum.FILE_ID, { manufacturer: "development", product: 1, timeCreated: START, type: "activity" });
  for (let i = 0; i < seconds; i++) {
    enc.onMesg(Profile.MesgNum.RECORD, {
      timestamp: new Date(START.getTime() + i * 1000),
      heartRate: 120 + (i % 30),
      enhancedSpeed: 3 + (i % 10) / 10,
      distance: i * 3.2,
      cadence: 85,
      power: 250,
      enhancedAltitude: 10 + i / 10,
      temperature: 12,
      positionLat: Math.round((52.37 / 180) * 2 ** 31),
      positionLong: Math.round((4.89 / 180) * 2 ** 31),
    });
  }
  enc.onMesg(Profile.MesgNum.LAP, {
    timestamp: new Date(START.getTime() + seconds * 1000),
    startTime: START,
    totalElapsedTime: seconds,
    totalTimerTime: seconds,
    totalDistance: seconds * 3.2,
    avgHeartRate: 135,
    maxHeartRate: 149,
    enhancedAvgSpeed: 3.45,
    avgCadence: 85,
    avgPower: 250,
    totalAscent: 6,
    totalDescent: 0,
    lapTrigger: "manual",
  });
  return enc.close();
}

export function buildZip(seconds = 600): Uint8Array {
  return zipSync({ "123_ACTIVITY.fit": buildFit(seconds) });
}
