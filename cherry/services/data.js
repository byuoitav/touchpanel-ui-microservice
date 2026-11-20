class DataService extends EventTarget {
    constructor(apiService) {
        super();
        this.apiService = apiService;
        this.panel = null;
        this.inputs = [];
        this.displays = [];
        this.audioDevices = [];
        this.audioConfig = new Map();
        this.presets = [];
        this.panels = [];
        this.inputReachability = new Map();
        this.dividerSensor = null;
        this.camLink = null;
        this._reloading = false;
    }

    async init() {
        this.createInputs();
        this.createOutputs();
        this.createPseudoInputs();
        this.createPresets();
        this.createPanels();

        this.inputReachability = APIService.room.config.input_reachability;

        this.dividerSensor = APIService.room.config.devices.find(d =>
            deviceHasRole(d, "DividerSensor")
        );

        if (this.dividerSensor != null) {
            await this.setCurrentPreset();
            // Poll for preset changes every 30 seconds
            setInterval(() => {
                this.setCurrentPreset(true);
            }, 30000);
        }

        window.SocketService?.restoreAudioState();
        console.log("DataService initialized with inputs, outputs, presets, and panels.");
        // Emit loaded event after all async setup is done
        setTimeout(() => {
            this.dispatchEvent(new CustomEvent("loaded", { detail: true }));
        }, 0);
    }

    rebuildFromStatus() {
        const currentPresetName = this.panel?.preset?.name;

        this.displays = [];
        this.audioDevices = [];
        this.audioConfig = new Map();
        this.presets = [];
        this.panels = [];

        this.createOutputs();
        this.createPresets();
        this.createPanels();

        if (currentPresetName && this.panel) {
            const currentPreset = this.presets.find(p => p.name === currentPresetName);
            if (currentPreset) {
                this.panel.preset = currentPreset;
            }
        }
        window.SocketService?.restoreAudioState();
    }

    createInputs() {
        const uiconfig = APIService.room.uiconfig;
        const config = APIService.room.config;
        if (!uiconfig.inputConfiguration) return;

        for (const ic of uiconfig.inputConfiguration) {
            const name = ic.name.split("|")[0];
            const inputDevice = config.devices.find(i => i.name === name);
            if (inputDevice && deviceHasRole(inputDevice, "VideoIn")) {
                const dispname = ic.displayname || inputDevice.display_name;
                const subs = (ic.subInputs || []).map(io => new Input(io.name, io.displayname, io.icon, []));
                this.inputs.push(new Input(ic.name, dispname, ic.icon, subs));
            }
        }
        console.info("Inputs:", this.inputs);
    }

    createOutputs() {
        const status = APIService.room.status;
        const config = APIService.room.config;
        const uiconfig = APIService.room.uiconfig;

        // Displays
        if (status.displays) {
            for (const s of status.displays) {
                const deviceConf = config.devices.find(d => d.name === s.name);
                const uiConf = uiconfig.outputConfiguration.find(d => d.name === s.name);
                if (deviceConf && uiConf) {
                    const hidden = deviceHasRole(deviceConf, "hidden");
                    this.displays.push(new Display(
                        s.name, deviceConf.display_name, s.power,
                        Input.getInput(s.input, this.inputs),
                        s.blanked, uiConf.icon, hidden
                    ));
                }
            }
        }

        // AudioDevices
        if (status.audioDevices) {
            for (const s of status.audioDevices) {
                const deviceConf = config.devices.find(d => d.name === s.name);
                const uiConf = uiconfig.outputConfiguration.find(d => d.name === s.name);
                if (deviceConf && uiConf) {
                    this.audioDevices.push(new AudioDevice(
                        s.name, deviceConf.display_name, s.power,
                        Input.getInput(s.input, this.inputs),
                        s.muted, s.volume, uiConf.icon, deviceConf.type._id, 100
                    ));
                }
            }
        }

        // AudioConfig map
        if (uiconfig.audioConfiguration) {
            for (const ac of uiconfig.audioConfiguration) {
                const disp = this.displays.find(d => d.name === ac.display);
                const audioDevices = this.audioDevices.filter(a => ac.audioDevices.includes(a.name));
                this.audioConfig.set(disp, new AudioConfig(disp, audioDevices, ac.roomWide));
            }
        }
    }

    createPseudoInputs() {
        const pi = APIService.room.uiconfig.pseudoInputs;
        if (!pi) return;
        for (const p of pi) {
            console.log("pseudo input:", p);
        }
    }

    createPresets() {
        const presets = APIService.room.uiconfig.presets;
        for (const p of presets) {
            const displays = Device.filterDevices(p.displays, this.displays);
            const audioDevices = Device.filterDevices(p.audioDevices, this.audioDevices);
            const inputs = Device.filterDevices(p.inputs, this.inputs);
            const independentAudioDevices = Device.filterDevices(p.independentAudioDevices, this.audioDevices);

            let audioTypes;
            if (p.audioGroups) {
                audioTypes = new Map();
                for (const [key, group] of Object.entries(p.audioGroups)) {
                    audioTypes.set(key, Device.filterDevices(group, this.audioDevices));
                }
            }

            const preset = new Preset(
                p.name, p.icon, displays, audioDevices, inputs,
                p.shareableDisplays, independentAudioDevices, audioTypes,
                30, 30, p.commands, p.volumeMatches, p.cameras, p.recording, p.audioGroups
            );
            this.initializePresetAudio(preset);
            this.presets.push(preset);
        }
    }

    initializePresetAudio(preset) {
        const levels = preset.audioDevices.map(a => a.volume).filter(v => Number.isFinite(v));
        preset.masterVolume = levels.length ? Math.max(...levels) : 0;
        preset.masterMute = preset.audioDevices.length > 0 && preset.audioDevices.every(a => a.muted);
        this.updateMixLevels(preset);
    }

    updateMixLevels(preset) {
        if (preset.masterVolume <= 0) return;
        for (const device of preset.audioDevices) {
            if (Number.isFinite(device.volume)) {
                device.mixlevel = Math.min(100, Math.max(0, Math.round(device.volume * 100 / preset.masterVolume)));
            }
        }
    }

    applyAudioStatus(status) {
        for (const state of status.audioDevices || []) {
            const device = this.audioDevices.find(a => a.name === state.name);
            if (!device) continue;
            if (Number.isFinite(state.volume)) device.volume = state.volume;
            if (typeof state.muted === "boolean") device.muted = state.muted;
        }
        for (const preset of this.presets) this.initializePresetAudio(preset);
        for (const device of this.audioDevices) {
            this.updateAudioSliderVolumeState(device);
            this.updateAudioSliderMuteState(device.name, device.muted);
        }
        this.renderMasterAudio();
    }

    createPanels() {
        for (const p of APIService.room.uiconfig.panels) {
            const preset = this.presets.find(pre => pre.name === p.preset);
            const panel = new Panel(p.hostname, p.uipath, preset, p.features);
            if (p.hostname === APIService.piHostname) panel.render = true;
            this.panels.push(panel);
        }
        this.panel = this.panels.find(p => p.hostname === APIService.piHostname);
    }

    async setCurrentPreset(reload = false) {
        if (!this.panel.features.includes("preset-switch")) return;

        const url = `http://${this.dividerSensor.address}:10000/divider/preset/${APIService.piHostname}`;

        try {
            const response = await fetch(url);
            if (!response.ok) throw new Error("HTTP error");
            let presetName = await response.text();
            if (typeof presetName !== 'string') presetName = String(presetName);
            presetName = presetName.trim();
            console.log("[setCurrentPreset] fetched preset name:", JSON.stringify(presetName));
            const preset = this.presets.find(p => typeof p.name === 'string' && p.name.toLowerCase() === presetName.toLowerCase());
            if (preset) {
                const prevPreset = this.panel.preset;
                console.log("[setCurrentPreset] setting preset to", preset.name);
                this.panel.preset = preset;
                // Reloads the UI if the divider sensor response changed the preset
                if (prevPreset?.name !== preset.name && reload) {
                    if (this._reloading) return;
                    this._reloading = true;
                    console.log("[setCurrentPreset] refreshing");
                    location.assign("http://" + location.hostname + ":8888/");
                }
            } else {
                console.warn("[setCurrentPreset] preset not found for name:", JSON.stringify(presetName), "available:", this.presets.map(p => p.name));
            }
        } catch (err) {
            console.error("Failed to get preset, retrying...", err);
            setTimeout(() => this.setCurrentPreset(), 5000);
        }
    }

    update(event) {
        console.log("Received event for update:", event.key, event.value, event["target-device"].deviceID);
        // Your Event.fromJson sets it as `detail`
        const e = event;
        console.log("e.key:", e.key);
        switch (e.key) {
            case "power":
                this.updateDeviceState(e.key, e.value, e["target-device"].deviceID);
                break;
            case "input":
                this.updateDeviceState(e.key, e.value, e["target-device"].deviceID.split("-")[2]);
                break;
            case "blanked":
                this.updateDeviceState(e.key, e.value, e["target-device"].deviceID.split("-")[2]);
                break;
            case "muted":
            case "volume":
                this.updateDeviceState(e.key, e.value, e["target-device"].deviceID);
                break;
            case "master-volume":
            case "master-mute":
                this.updateMasterState(e.key, e.value, e.data);
                break;
            case "mix-mute": {
                const deviceName = this.shortDeviceName(e["target-device"].deviceID);
                const audioDevice = this.audioDevices.find(a => a.name === deviceName);
                if (audioDevice) audioDevice.mixmute = e.value.toLowerCase() === "true";
                break;
            }
            case "mix-level": {
                const deviceName = this.shortDeviceName(e["target-device"].deviceID);
                const audioDevice = this.audioDevices.find(a => a.name === deviceName);
                const level = Number(e.value);
                if (audioDevice && Number.isFinite(level)) {
                    audioDevice.mixlevel = Math.min(100, Math.max(0, level));
                    this.updateAudioSliderVolumeState(audioDevice);
                }
                break;
            }
            case "preset-switch": {
                const host = APIService.piHostname; 
                // const host = window.APIService.piHostname;

                if (typeof host !== "string" || host.length === 0) {
                    console.warn("[preset-switch] Missing/invalid APIService.piHostname:", host, "event:", e);
                    break;
                }

                const targetDeviceId = e["target-device"].deviceID;
                if (typeof targetDeviceId !== "string" || targetDeviceId.length === 0) {
                    console.warn('[preset-switch] Missing/invalid event["target-device"].deviceID:', targetDeviceId, "event:", e);
                    break;
                }

                // Only react if this event is for *this* panel
                if (host.toLowerCase() === targetDeviceId.toLowerCase()) {
                    const presetName = e?.value;
                    if (typeof presetName !== "string" || presetName.length === 0) {
                        console.warn("[preset-switch] Missing/invalid preset name (e.value):", presetName, "event:", e);
                        break;
                    }

                    const preset = this.presets.find(
                        p => typeof p?.name === "string" && p.name.toLowerCase() === presetName.toLowerCase()
                    );

                    if (preset) {
                        if (this.panel?.preset?.name !== preset.name) {
                            if (this._reloading) break;
                            this._reloading = true;
                            console.log("preset changed from", this.panel?.preset?.name, "to", preset.name, "- reloading page");
                            location.assign("http://" + location.hostname + ":8888/");
                        } else {
                            console.log("[preset-switch] preset unchanged:", preset.name);
                        }
                    } else {
                        console.warn("[preset-switch] Preset not found:", presetName);
                    }
                }
                break;
            }
        }
    }

    updateDeviceState(key, value, deviceName) {
        console.log("Updating device state:", key, value, deviceName);
        const shortDeviceName = this.shortDeviceName(deviceName);
        if (key === "power" || key === "input") {
            // check if the device is in the preset
            const presetDeviceNames = [...this.panel.preset.displays.map(d => d.name), ...this.panel.preset.audioDevices.map(a => a.name)];
            if (!presetDeviceNames.includes(shortDeviceName) && !presetDeviceNames.includes(deviceName)) {
                console.log("Device", deviceName, shortDeviceName, "not in current preset, ignoring update.");
                return;
            }

            // Update the UI power button state if the power state changes
            if (key === "power" && value == "standby") { handlePowerOffClick(true); }
            if (key === "power" && value == "on") { startPowerOnAttempt(true); }
            let device = this.displays.find(d => d.name === shortDeviceName || d.name === deviceName) ||
                this.audioDevices.find(a => a.name === shortDeviceName || a.name === deviceName);
            if (device) {
                if (key === "power") {
                    console.log("Updating device power state:", value);
                    device.power = value;
                }
                if (key === "input") {
                    device.input = Input.getInput(value, this.inputs);
                    console.log("Updated device input:", device.input);
                    window.components.display.updateDisplayUI(device.name, device.input ? device.input.displayname : "BLANK", device.input ? device.input.icon : "blank");
                }
            }
        } else if (key === "blanked") {
            const display = this.displays.find(d => d.name === shortDeviceName || d.name === deviceName);
            if (display) {
                display.blanked = value.toLowerCase() === "true";
            }
            if (display && display.blanked) {
                window.components.display.updateDisplayUI(display.name, "BLANK");
            }
        } else if (key === "muted") {
            const audioDevice = this.audioDevices.find(a => a.name === shortDeviceName || a.name === deviceName);
            if (audioDevice) {
                audioDevice.muted = value.toLowerCase() === "true";
                this.updateAudioSliderMuteState(audioDevice.name, audioDevice.muted);
            }

        } else if (key === "volume") {
            const audioDevice = this.audioDevices.find(a => a.name === shortDeviceName || a.name === deviceName);
            const level = Number(value);
            if (audioDevice && Number.isFinite(level)) {
                audioDevice.volume = Math.min(100, Math.max(0, level));
                this.updateAudioSliderVolumeState(audioDevice);
            }
        }
    }

    shortDeviceName(deviceName) {
        const parts = String(deviceName || "").split("-");
        return parts.length >= 3 ? parts.slice(2).join("-") : deviceName;
    }

    updateAudioSliderMuteState(deviceName, muted) {
        const sliders = window.components?.audioControl?.sliders || [];
        for (const slider of sliders) {
            if (slider.options?.id === deviceName) {
                slider.setMuted(muted);
            }
        }
    }

    updateAudioSliderVolumeState(device) {
        const isMix = this.panel?.preset?.audioDevices.includes(device);
        for (const slider of window.components?.audioControl?.sliders || []) {
            if (slider.options?.id === device.name) {
                slider.setValue(isMix ? device.mixlevel : device.volume, false);
            }
        }
    }

    renderMasterAudio() {
        const preset = this.panel?.preset;
        if (!preset) return;
        const sliders = [window.components?.display?.masterVolume,
            ...(window.components?.audioControl?.sliders || []).filter(s => s.options?.id === "master")];
        for (const slider of sliders) {
            slider?.setValue(preset.masterVolume, false);
            slider?.setMuted(preset.masterMute);
        }
    }

    updateMasterState(key, value, data) {
        const presetName = typeof data === "string" ? data : data?.preset;
        const source = this.presets.find(p => p.name === presetName);
        const outputs = data?.audioDevices || source?.audioDevices.map(a => a.name) || [];
        for (const p of this.presets) {
            const sameOutputs = outputs.length > 0 && p.audioDevices.length === outputs.length &&
                p.audioDevices.every(a => outputs.includes(a.name));
            if (p.name === presetName || sameOutputs || (p.volumeMatches && p.volumeMatches.includes(presetName))) {
                if (key === "master-volume") {
                    const level = Number(value);
                    if (Number.isFinite(level)) {
                        p.masterVolume = Math.min(100, Math.max(0, level));
                    }
                } else if (key === "master-mute") {
                    p.masterMute = value.toLowerCase() === "true";
                }
            }
        }
        this.renderMasterAudio();
    }


    getInputConfiguration(input) {
        return APIService.room.config.devices.find(d => d.name === input.name);
    }
}


function deviceHasRole(device, role) {
    return device?.roles?.some(r => r._id === role);
}
