class SocketService extends EventTarget {
  constructor() {
    super();
    this.screenoff = false;
    this.audioSettings = new Map();
    this.pendingAudio = new Map();
    this.reconnectTimer = null;
    this.syncingAudio = false;
    this.connect();
  }

  connect() {
    if (this.ws && this.ws.readyState < 2) return;
    clearTimeout(this.reconnectTimer);
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const ws = this.ws = new WebSocket(`${protocol}//${window.location.host}/websocket`);
    console.log("Connecting to websocket...", this.ws);

    ws.onopen = () => {
      console.log("WebSocket connected");
      this.dispatchEvent(new CustomEvent("open"));
      this.resyncAudio();
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      console.log("WebSocket closed");
      this.dispatchEvent(new CustomEvent("close"));
      this.reconnectTimer = setTimeout(() => this.connect(), 2000);
    };
    ws.onerror = () => ws.close();

    ws.onmessage = (msg) => {
      this.handleMessage(msg.data);
    };
  }

  isAudioSetting(event) {
    return ["master-volume", "master-mute", "mix-level", "mix-mute"].includes(event.key);
  }

  acceptAudioEvent(event) {
    const setting = this.isAudioSetting(event);
    if (!setting && !["volume", "muted"].includes(event.key)) return false;
    const key = `${event.key}:${event["target-device"]?.deviceID}`;
    if (setting) {
      const previous = this.audioSettings.get(key);
      if (previous?.timestamp && event.timestamp && Date.parse(event.timestamp) <= Date.parse(previous.timestamp)) return true;
      this.audioSettings.delete(key);
      this.audioSettings.set(key, event);
    }
    if (!window.DataService?.panel || this.syncingAudio) {
      this.pendingAudio.delete(key);
      this.pendingAudio.set(key, event);
    } else {
      window.DataService.update(event);
    }
    return true;
  }

  restoreAudioState() {
    if (!window.DataService?.panel) return;
    for (const event of this.audioSettings.values()) window.DataService.update(event);
    for (const event of this.pendingAudio.values()) window.DataService.update(event);
    this.pendingAudio.clear();
    // Recover mix ratios from current physical volumes, then restore explicit
    // mix choices (also needed when master volume is zero).
    for (const preset of window.DataService.presets) window.DataService.updateMixLevels(preset);
    for (const event of this.audioSettings.values()) {
      if (event.key === "mix-level") window.DataService.update(event);
    }
    for (const device of window.DataService.audioDevices) window.DataService.updateAudioSliderVolumeState(device);
  }

  async resyncAudio() {
    if (!window.DataService?.panel || this.syncingAudio) return;
    this.syncingAudio = true;
    try {
      const status = await window.APIService.refreshRoomStatus(15000);
      window.DataService.applyAudioStatus(status);
    } catch (err) {
      console.error("Unable to refresh audio state after reconnect", err);
    } finally {
      this.syncingAudio = false;
      this.restoreAudioState();
    }
  }

  send(data) {
    this.ws.send(JSON.stringify(data));
  }

  handleMessage(message) {
    try {
      if (typeof message === "string" && message.includes("keepalive")) {
        this.send({ type: "ping" });
      } else if (typeof message === "string" && message.includes("refresh")) {
        console.log("refreshing");
        location.assign("http://" + location.hostname + ":8888/");
      } else if (typeof message === "string" && message.includes("screenoff")) {
        console.log("adding screenoff element");
        this.screenoff = true;
      } else if (typeof message === "string" && message.includes("websocketTest")) {
        console.log("Received Websocket Test Message");
        this.send({ type: "websocketTest" });
      } else {
        let data = message;
        if (typeof data === "string") {
          try { data = JSON.parse(data); } catch (_) { }
        }
        if (typeof data === "string") {
          try { data = JSON.parse(data); } catch (_) { }
        }
        if (data.key === "audio-state") {
          const wasSyncing = this.syncingAudio;
          this.syncingAudio = true;
          this.audioSettings.clear();
          for (const [key, event] of this.pendingAudio) {
            if (this.isAudioSetting(event)) this.pendingAudio.delete(key);
          }
          for (const event of data.data || []) this.acceptAudioEvent(event);
          this.syncingAudio = wasSyncing;
          if (!wasSyncing) this.restoreAudioState();
        } else if (data.key && !data.key.includes("Error")) {
          if (data.key === "power" && data.value === "standby") {
            this.audioSettings.clear();
            this.pendingAudio.clear();
          }
          if (!this.acceptAudioEvent(data)) window.DataService?.update(data);
        } 
      }
    } catch (err) {
      console.error("Error handling message:", err, "raw message:", message);
    }
  }
}

// BasicRoomInfo
class BasicRoomInfo {
    constructor(roomID) {
        this.BuildingID = "";
        this.RoomID = "";

        if (roomID == null || roomID === undefined) return;

        const split = roomID.split("-");
        if (split.length === 2) {
            this.BuildingID = split[0];
            this.RoomID = split[0] + "-" + split[1];
        }
    }
}

// BasicDeviceInfo
class BasicDeviceInfo {
    constructor(deviceID) {
        this.BuildingID = "";
        this.RoomID = "";
        this.DeviceID = "";

        if (deviceID == null || deviceID === undefined) return;

        const split = deviceID.split("-");
        if (split.length === 3) {
            this.BuildingID = split[0];
            this.RoomID = split[0] + "-" + split[1];
            this.DeviceID = split[0] + "-" + split[1] + "-" + split[2];
        }
    }
}

// DateConverter
class DateConverter {
    static serialize(date) {
        function pad(n) {
            return n < 10 ? "0" + n : n;
        }

        return (
            date.getUTCFullYear() +
            "-" +
            pad(date.getUTCMonth() + 1) +
            "-" +
            pad(date.getUTCDate()) +
            "T" +
            pad(date.getUTCHours()) +
            ":" +
            pad(date.getUTCMinutes()) +
            ":" +
            pad(date.getUTCSeconds()) +
            "Z"
        );
    }

    static deserialize(dateStr) {
        return new Date(dateStr);
    }
}

// Event
class Event {
    constructor() {
        this.GeneratingSystem = "";
        this.Timestamp = undefined;  // Date
        this.EventTags = [];         // Array of strings
        this.TargetDevice = new BasicDeviceInfo(undefined);
        this.AffectedRoom = new BasicRoomInfo(undefined);
        this.Key = "";
        this.Value = "";
        this.User = "";
        this.Data = undefined;       // any
    }

    hasTag(tag) {
        return this.EventTags.includes(tag);
    }

    toJSON() {
        return {
            "generating-system": this.GeneratingSystem,
            timestamp: this.Timestamp,
            "event-tags": this.EventTags,
            "target-device": {
                buildingID: this.TargetDevice.BuildingID,
                roomID: this.TargetDevice.RoomID,
                deviceID: this.TargetDevice.DeviceID
            },
            "affected-room": {
                buildingID: this.AffectedRoom.BuildingID,
                roomID: this.AffectedRoom.RoomID
            },
            key: this.Key,
            value: this.Value,
            user: this.User,
            data: this.Data
        };
    }
}

