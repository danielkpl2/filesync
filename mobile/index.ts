// Background tasks must be defined before the app renders so the OS can run them headlessly.
import "./src/background/syncTask";

// Register the Expo Router app entry last.
import "expo-router/entry";
