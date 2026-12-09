// ===== Settings you can change =====
const NODE_ID = "christian";
const TEST_MESSAGE = "Hello from Christian's mesh app!";
const KEY_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function makeKey() {                        // random XXXX-XXXX verification key
  const r = crypto.getRandomValues(new Uint8Array(8));
  const s = [...r].map((b) => KEY_CHARS[b % KEY_CHARS.length]).join("");
  return s.slice(0, 4) + "-" + s.slice(4);
}

let currentKey = makeKey();

function sensorMessage() {                  // same format as the class verification packet
  return JSON.stringify({
    node_id: NODE_ID,
    timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    data_packs: [{ variable: "verification_key", value: currentKey }],
  });
}

// ===== Meshtastic Bluetooth IDs (from Meshtastic docs) =====
const SERVICE   = "6ba1b218-15a8-461f-9fa8-5dcae273eafd";
const TORADIO   = "f75c76d2-129e-4dad-a1dd-7866124401e7"; // we write here
const FROMRADIO = "2c55e69e-4993-11ed-b878-0242ac120002"; // we read here
const FROMNUM   = "ed9da18c-a800-4f66-a670-aa7547e34453"; // notifies "new data"
const BROADCAST = 0xffffffff;
const TEXT_APP = 1, ROUTING_APP = 5;

let device, toRadio, fromRadio, fromNum;
let reading = false, readAgain = false;
const nodeNames = {};      // node number -> short name
const pending = {};        // packet id -> log element (for ACK status)

const $ = (id) => document.getElementById(id);

// ===== Tiny protobuf helpers (just enough for Meshtastic) =====
function varint(n) {
  const out = [];
  while (n > 127) { out.push((n % 128) | 128); n = Math.floor(n / 128); }
  out.push(n);
  return out;
}
const tag = (field, wire) => varint(field * 8 + wire);
const fixed32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const lenField = (field, bytes) => [...tag(field, 2), ...varint(bytes.length), ...bytes];

function readVarint(buf, i) {
  let val = 0, mul = 1, low = 0, shift = 0, b;
  do {
    b = buf[i++];
    val += (b & 127) * mul; mul *= 128;
    if (shift < 32) low |= (b & 127) << shift;
    shift += 7;
  } while (b & 128);
  if (val >= 2 ** 32) val = low | 0;     // negative int32 (like RSSI)
  return [val, i];
}

// Returns { fieldNumber: [values...] }
function decode(buf) {
  const out = {};
  let i = 0;
  while (i < buf.length) {
    let key, v;
    [key, i] = readVarint(buf, i);
    const field = Math.floor(key / 8), wire = key % 8;
    if (wire === 0) [v, i] = readVarint(buf, i);
    else if (wire === 2) { let len; [len, i] = readVarint(buf, i); v = buf.subarray(i, i + len); i += len; }
    else if (wire === 5) { v = new DataView(buf.buffer, buf.byteOffset + i, 4).getUint32(0, true); i += 4; }
    else if (wire === 1) { i += 8; continue; }
    else break;
    (out[field] ||= []).push(v);
  }
  return out;
}
const get = (msg, field) => msg[field]?.[0];

// ===== Build outgoing messages =====
function wantConfig() {                              // ToRadio { want_config_id = 3 }
  return new Uint8Array([...tag(3, 0), ...varint(Math.floor(Math.random() * 1e9))]);
}

function textPacket(text, channel, id) {
  const data = [...tag(1, 0), ...varint(TEXT_APP),                       // Data.portnum
                ...lenField(2, new TextEncoder().encode(text))];        // Data.payload
  const packet = [
    ...tag(2, 5), ...fixed32(BROADCAST),   // MeshPacket.to
    ...tag(3, 0), ...varint(channel),      // MeshPacket.channel
    ...lenField(4, data),                  // MeshPacket.decoded
    ...tag(6, 5), ...fixed32(id),          // MeshPacket.id
    ...tag(10, 0), ...varint(1),           // MeshPacket.want_ack
  ];
  return new Uint8Array(lenField(1, packet)); // ToRadio.packet
}

// ===== Bluetooth =====
async function connect() {
  try {
    setStatus("connecting");
    device = await navigator.bluetooth.requestDevice({ filters: [{ services: [SERVICE] }] });
    device.addEventListener("gattserverdisconnected", () => { setStatus("disconnected"); log("sys", "Disconnected"); });
    const server = await device.gatt.connect();
    const svc = await server.getPrimaryService(SERVICE);
    toRadio   = await svc.getCharacteristic(TORADIO);
    fromRadio = await svc.getCharacteristic(FROMRADIO);
    fromNum   = await svc.getCharacteristic(FROMNUM);

    $("channel").innerHTML = "";
    await toRadio.writeValue(wantConfig());   // ask radio for its config + channels
    await readAll();
    await fromNum.startNotifications();
    fromNum.addEventListener("characteristicvaluechanged", readAll);

    setStatus("connected");
    log("sys", `Connected to ${device.name}`);
  } catch (e) {
    setStatus("disconnected");
    log("err", "Connect failed: " + e.message);
  }
}

// Read FromRadio until it's empty
async function readAll() {
  if (reading) { readAgain = true; return; }
  reading = true;
  try {
    do {
      readAgain = false;
      while (true) {
        const val = await fromRadio.readValue();
        if (val.byteLength === 0) break;
        handleFromRadio(new Uint8Array(val.buffer));
      }
    } while (readAgain);
  } catch (e) {
    log("err", "Read error: " + e.message);
  }
  reading = false;
}

function handleFromRadio(buf) {
  const msg = decode(buf);

  const nodeInfo = get(msg, 4);                       // FromRadio.node_info
  if (nodeInfo) {
    const n = decode(nodeInfo), user = get(n, 2);
    if (user) nodeNames[get(n, 1)] = new TextDecoder().decode(get(decode(user), 3) || new Uint8Array());
  }

  const channel = get(msg, 10);                       // FromRadio.channel
  if (channel) addChannel(decode(channel));

  const packet = get(msg, 2);                         // FromRadio.packet
  if (packet) handlePacket(decode(packet));
}

function addChannel(ch) {
  const index = get(ch, 1) || 0, role = get(ch, 3) || 0;
  if (role === 0) return;                             // disabled
  const settings = get(ch, 2) ? decode(get(ch, 2)) : {};
  let name = settings[3] ? new TextDecoder().decode(settings[3][0]) : "";
  if (!name) name = role === 1 ? "Primary (default)" : `Channel ${index}`;
  $("channel").add(new Option(`${index}: ${name}`, index));
}

function handlePacket(p) {
  const data = get(p, 4);
  if (!data) return;                                  // encrypted for another channel
  const d = decode(data);
  const port = get(d, 1), payload = get(d, 2) || new Uint8Array();
  const ch = get(p, 3) || 0;

  if (port === ROUTING_APP) {                         // ACK for something we sent
    const reqId = get(d, 6), el = pending[reqId];
    if (el) {
      const err = get(decode(payload), 3) || 0;
      el.querySelector(".ack").textContent = err === 0 ? " ✓ delivered" : ` ✗ error ${err}`;
      delete pending[reqId];
    }
    return;
  }

  if (port !== TEXT_APP) return;
  if (ch !== Number($("channel").value)) return;      // only show selected channel
  if (get(p, 2) !== BROADCAST) return;                // skip direct messages

  const from = get(p, 1);
  const name = nodeNames[from] || "!" + from.toString(16).padStart(8, "0");
  const rssi = get(p, 12);
  log("rx", `${name}: ${new TextDecoder().decode(payload)}${rssi ? `  (${rssi} dBm)` : ""}`);
}

async function send(text) {
  const via = $("via").value;
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > 233) return log("err", `Message too long (${bytes}/233 bytes)`);
  if (via === "mqtt" || via === "both") await mqttSend(text);
  if (via === "radio" || via === "both") await radioSend(text);
}

async function radioSend(text) {
  if (!toRadio || !device?.gatt.connected) return log("err", "Radio not connected");
  const ch = Number($("channel").value);
  const id = Math.floor(Math.random() * 0xfffffffe) + 1;
  try {
    await toRadio.writeValue(textPacket(text, ch, id));
    pending[id] = log("tx", `me → ch${ch}: ${text}`, true);
  } catch (e) {
    log("err", "Send failed: " + e.message);
  }
}

// ===== UI =====
function setStatus(s) {
  $("status").textContent = s;
  $("status").className = "badge " + s;
  const on = s === "connected";
  $("connectBtn").disabled = s !== "disconnected";
  $("disconnectBtn").disabled = !on;
  $("channel").disabled = !on;
  updateSendButtons();
}

function updateSendButtons() {
  const radioOn = !!device?.gatt.connected;
  const mqttOn = typeof mqttClient !== "undefined" && !!mqttClient?.connected;
  const via = $("via").value;
  const ok = via === "radio" ? radioOn : via === "mqtt" ? mqttOn : radioOn || mqttOn;
  $("sendTest").disabled = !ok;
  $("sendSensor").disabled = !ok;
}

function log(type, text, withAck = false) {
  const div = document.createElement("div");
  div.className = type;
  div.textContent = `[${new Date().toLocaleTimeString()}] ${text}`;
  if (withAck) {
    const ack = document.createElement("span");
    ack.className = "ack";
    ack.textContent = " … waiting";
    div.appendChild(ack);
  }
  $("log").appendChild(div);
  $("log").scrollTop = $("log").scrollHeight;
  return div;
}

function updatePreview() {
  $("preview").textContent = sensorMessage();
}

window.addEventListener("load", () => {
  if (!navigator.bluetooth) log("err", "This browser has no Web Bluetooth. Use Chrome (Android/PC) or Bluefy (iPhone).");
  $("testText").textContent = TEST_MESSAGE;
  updatePreview(); setInterval(updatePreview, 1000);
  $("connectBtn").onclick = connect;
  $("disconnectBtn").onclick = () => device?.gatt.disconnect();
  $("sendTest").onclick = () => send(TEST_MESSAGE);
  $("sendSensor").onclick = async () => { await send(sensorMessage()); currentKey = makeKey(); };
  $("channel").onchange = () => log("sys", `Switched to channel ${$("channel").value}`);
  $("via").onchange = updateSendButtons;
  $("clearBtn").onclick = () => ($("log").innerHTML = "");
  setStatus("disconnected");
});
