package socket

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/byuoitav/common/v2/events"
)

func audioEvent(key, target, value string, seconds int64) events.Event {
	return events.Event{Key: key, Value: value, TargetDevice: events.BasicDeviceInfo{DeviceID: target}, Timestamp: time.Unix(seconds, 0)}
}

func snapshotEvents(t *testing.T, state *audioState) []events.Event {
	t.Helper()
	body, err := json.Marshal(state.snapshot())
	if err != nil {
		t.Fatal(err)
	}
	var snapshot struct {
		Key  string         `json:"key"`
		Data []events.Event `json:"data"`
	}
	if err := json.Unmarshal(body, &snapshot); err != nil {
		t.Fatal(err)
	}
	if snapshot.Key != "audio-state" || snapshot.Data == nil {
		t.Fatalf("invalid snapshot: %s", body)
	}
	return snapshot.Data
}

func TestAudioSnapshotRetainsLatestSettingsForNewBrowsers(t *testing.T) {
	var state audioState
	state.remember(audioEvent("master-volume", "ITB-1108-Displays", "30", 1))
	state.remember(audioEvent("mix-level", "ITB-1108-D2", "80", 2))
	state.remember(audioEvent("master-volume", "ITB-1108-Displays", "65", 3))
	state.remember(audioEvent("master-mute", "ITB-1108-Displays", "true", 4))
	state.remember(audioEvent("master-volume", "ITB-1108-Displays", "30", 1))
	state.remember(audioEvent("volume", "ITB-1108-D2", "52", 5))
	got := snapshotEvents(t, &state)
	if len(got) != 3 || got[0].Key != "mix-level" || got[1].Value != "65" || got[2].Value != "true" {
		t.Fatalf("unexpected retained events: %+v", got)
	}
	// Snapshot generation is read-only; every new browser gets the same values.
	if len(snapshotEvents(t, &state)) != 3 {
		t.Fatal("snapshot consumed retained settings")
	}
}

func TestAudioSnapshotSeparatesDevicesAndIgnoresDuplicateEchoes(t *testing.T) {
	var state audioState
	first := audioEvent("mix-mute", "ITB-1108-D1", "true", 1)
	state.remember(first)
	state.remember(audioEvent("mix-mute", "ITB-1108-D2", "false", 2))
	state.remember(first)
	got := snapshotEvents(t, &state)
	if len(got) != 2 || got[0].TargetDevice.DeviceID != "ITB-1108-D1" || got[1].TargetDevice.DeviceID != "ITB-1108-D2" {
		t.Fatalf("unexpected events: %+v", got)
	}
	state.remember(audioEvent("power", "ITB-1108-D1", "standby", 3))
	if len(snapshotEvents(t, &state)) != 0 {
		t.Fatal("power-off retained settings from the previous room session")
	}
}

func TestBrowserEventJSONPreservesRoutingAndScopedMuteData(t *testing.T) {
	// Wire format emitted by Cherry's Event.toJSON().
	body := []byte(`{"event-tags":["ui-communication"],"target-device":{"deviceID":"ITB-1108-Displays"},"affected-room":{"roomID":"ITB-1108"},"key":"master-mute","value":"true","data":{"preset":"Displays","audioDevices":["D1","D2"]}}`)
	var event events.Event
	if err := json.Unmarshal(body, &event); err != nil {
		t.Fatal(err)
	}
	if !events.ContainsAnyTags(event, events.UICommunication) || event.TargetDevice.DeviceID != "ITB-1108-Displays" || event.AffectedRoom.RoomID != "ITB-1108" {
		t.Fatalf("event lost routing information: %+v", event)
	}
	if event.Data.(map[string]interface{})["preset"] != "Displays" {
		t.Fatalf("event lost mute scope: %+v", event.Data)
	}
}
