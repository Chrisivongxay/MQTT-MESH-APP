// ===== MQTT mode (send/receive Meshtastic packets over MQTT, in the browser) =====
// Browsers can only do MQTT over secure WebSockets (wss://), so the broker must support that.

const MQTT_DEFAULTS = {
  url: "wss://jolly-star-7fed.chrisivongxay.workers.dev/mqtt",
  user: "meshdev",
  pass: "large4cats",
  root: "msh/US",
  channel: "SENG3240",
  key: "/lUmI6wPrYPjwzvhaUgip7yiVLI939xy4tAcXwGlANQ=",                                   // channel PSK, base64 ("AQ==" = default)
};
const DEFAULT_PSK = [0xd4,0xf1,0xbb,0x3a,0x20,0x29,0x07,0x59,0xf0,0xbc,0xff,0xab,0xcf,0x4e,0x69,0x01];

let mqttClient = null, mqttKey = null, mqttCfg = null;
const MY_NODE = (() => {                         // random node number for this browser
  let n;
  try { n = Number(localStorage.getItem("myNode")); } catch {}
  if (!n) {
    n = (Math.floor(Math.random() * 0xfffffff0) + 1) >>> 0;
    try { localStorage.setItem("myNode", n); } catch {}
  }
  return n >>> 0;
})();
const myId = () => "!" + MY_NODE.toString(16).padStart(8, "0");

function expandKey(b64) {
  const raw = Uint8Array.from(atob(b64.trim()), (c) => c.charCodeAt(0));
  if (raw.length === 1) {
    if (raw[0] === 0) return null;               // no encryption
    const k = Uint8Array.from(DEFAULT_PSK);
    k[15] = (k[15] + raw[0] - 1) & 255;
    return k;
  }
  if (raw.length !== 16 && raw.length !== 32) throw new Error("Key must be 1, 16 or 32 bytes");
  return raw;
}

function channelHash(name, key) {
  let h = 0;
  for (const b of new TextEncoder().encode(name)) h ^= b;
  for (const b of key || []) h ^= b;
  return h;
}

// AES-CTR, same as the radio firmware. Encrypt and decrypt are the same operation.
async function meshCrypt(key, packetId, fromNode, data) {
  if (!key) return data;
  const nonce = new Uint8Array(16);
  const dv = new DataView(nonce.buffer);
  dv.setUint32(0, packetId >>> 0, true);         // packet id as 64-bit little endian
  dv.setUint32(8, fromNode >>> 0, true);         // sender node number
  const k = await crypto.subtle.importKey("raw", key, "AES-CTR", false, ["encrypt"]);
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CTR", counter: nonce, length: 64 }, k, data));
}

async function buildEnvelope(text) {
  const id = (Math.floor(Math.random() * 0xfffffffe) + 1) >>> 0;
  const data = new Uint8Array([...tag(1, 0), ...varint(TEXT_APP),
                               ...lenField(2, new TextEncoder().encode(text))]);
  const enc = await meshCrypt(mqttKey, id, MY_NODE, data);
  const packet = [
    ...tag(1, 5), ...fixed32(MY_NODE),                          // from
    ...tag(2, 5), ...fixed32(BROADCAST),                        // to
    ...tag(3, 0), ...varint(channelHash(mqttCfg.channel, mqttKey)), // channel hash
    ...lenField(5, enc),                                        // encrypted
    ...tag(6, 5), ...fixed32(id),                               // id
    ...tag(9, 0), ...varint(3),                                 // hop_limit
    ...tag(15, 0), ...varint(3),                                // hop_start
  ];
  return new Uint8Array([
    ...lenField(1, packet),                                     // ServiceEnvelope.packet
    ...lenField(2, new TextEncoder().encode(mqttCfg.channel)),  // channel_id
    ...lenField(3, new TextEncoder().encode(myId())),           // gateway_id
  ]);
}

async function handleMqttMessage(topic, payload) {
  try {
    const env = decode(new Uint8Array(payload));
    const p = decode(get(env, 1) || new Uint8Array());
    const from = get(p, 1) >>> 0;
    if (!from || from === MY_NODE) return;
    let dataBytes = get(p, 4);                                  // already decoded
    if (!dataBytes && get(p, 5)) dataBytes = await meshCrypt(mqttKey, get(p, 6), from, get(p, 5));
    if (!dataBytes) return;
    const d = decode(dataBytes);
    if (get(d, 1) !== TEXT_APP) return;
    const text = new TextDecoder().decode(get(d, 2) || new Uint8Array());
    const name = nodeNames[from] || "!" + from.toString(16).padStart(8, "0");
    log("rx", `[MQTT] ${name}: ${text}`);
  } catch { /* not decodable with our key: ignore */ }
}

function mqttConnect() {
  if (typeof mqtt === "undefined") return log("err", "MQTT library didn't load (check internet)");
  mqttCfg = {
    url: $("mqttUrl").value.trim(), user: $("mqttUser").value.trim(), pass: $("mqttPass").value,
    root: $("mqttRoot").value.trim(), channel: $("mqttChannel").value.trim(), key: $("mqttKey").value.trim(),
  };
  try { mqttKey = expandKey(mqttCfg.key); } catch (e) { return log("err", "Bad key: " + e.message); }

  setMqttStatus("connecting");
  mqttClient = mqtt.connect(mqttCfg.url, {
    username: mqttCfg.user || undefined, password: mqttCfg.pass || undefined,
    clientId: "web-" + myId().slice(1) + "-" + Math.random().toString(16).slice(2, 6),
    reconnectPeriod: 5000, connectTimeout: 10000,
  });
  mqttClient.on("connect", () => {
    const sub = `${mqttCfg.root}/2/e/${mqttCfg.channel}/#`;
    mqttClient.subscribe(sub);
    setMqttStatus("connected");
    log("sys", `MQTT connected to ${mqttCfg.url} as ${myId()}, listening on ${sub}`);
  });
  mqttClient.on("message", handleMqttMessage);
  mqttClient.on("error", (e) => log("err", "MQTT error: " + e.message));
  mqttClient.on("offline", () => setMqttStatus("disconnected"));
  mqttClient.on("reconnect", () => setMqttStatus("connecting"));
}

function mqttDisconnect() {
  mqttClient?.end(true);
  mqttClient = null;
  setMqttStatus("disconnected");
  log("sys", "MQTT disconnected");
}

async function mqttSend(text) {
  if (!mqttClient?.connected) return log("err", "MQTT not connected");
  const topic = `${mqttCfg.root}/2/e/${mqttCfg.channel}/${myId()}`;
  mqttClient.publish(topic, await buildEnvelope(text), (err) => {
    if (err) log("err", "MQTT send failed: " + err.message);
  });
  log("tx", `[MQTT] me → ${mqttCfg.channel}: ${text}`);
}

function setMqttStatus(s) {
  $("mqttStatus").textContent = s;
  $("mqttStatus").className = "badge " + s;
  $("mqttConnectBtn").disabled = s !== "disconnected";
  $("mqttDisconnectBtn").disabled = s === "disconnected";
  updateSendButtons();
}

window.addEventListener("load", () => {
  for (const [k, v] of Object.entries(MQTT_DEFAULTS)) $("mqtt" + k[0].toUpperCase() + k.slice(1)).value = v;
  $("mqttConnectBtn").onclick = mqttConnect;
  $("mqttDisconnectBtn").onclick = mqttDisconnect;
  setMqttStatus("disconnected");
});
