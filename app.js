const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const gainRange = document.getElementById("gainRange");
const gainValue = document.getElementById("gainValue");
const statusEl = document.getElementById("status");
const meterBar = document.getElementById("meterBar");
const micSelect = document.getElementById("micSelect");
const refreshDevicesBtn = document.getElementById("refreshDevicesBtn");

let audioContext;
let micStream;
let micSource;
let gainNode;
let analyserNode;
let rafId;
let audioInputDevices = [];

const BASE_AUDIO_CONSTRAINTS = {
  channelCount: 1,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: false,
};

function getLegacyGetUserMedia() {
  return (
    navigator.getUserMedia ||
    navigator.webkitGetUserMedia ||
    navigator.mozGetUserMedia ||
    navigator.msGetUserMedia
  );
}

function getUserMediaCompat(constraints) {
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    return navigator.mediaDevices.getUserMedia(constraints);
  }

  const legacyGetUserMedia = getLegacyGetUserMedia();
  if (!legacyGetUserMedia) {
    return Promise.reject(new Error("BROWSER_NOT_SUPPORTED"));
  }

  return new Promise((resolve, reject) => {
    legacyGetUserMedia.call(navigator, constraints, resolve, reject);
  });
}

function isSecureForMic() {
  return (
    window.isSecureContext ||
    location.hostname === "localhost" ||
    location.hostname === "127.0.0.1"
  );
}

function setStatus(text) {
  statusEl.textContent = `状态：${text}`;
}

function buildMediaConstraints(deviceId) {
  const audio = { ...BASE_AUDIO_CONSTRAINTS };
  if (deviceId) {
    audio.deviceId = { exact: deviceId };
  }
  return { audio, video: false };
}

function normalizeLabel(text) {
  return (text || "").toLowerCase();
}

function scoreAudioInputLabel(label) {
  const text = normalizeLabel(label);
  if (!text) return 0;

  const avoidWords = [
    "bluetooth",
    "airpods",
    "buds",
    "headset",
    "earphone",
    "hands-free",
    "handsfree",
    "wireless",
    "蓝牙",
    "耳机",
  ];
  const preferWords = ["phone", "built-in", "builtin", "internal", "内置", "手机", "麦克风"];

  let score = 0;
  avoidWords.forEach((word) => {
    if (text.includes(word)) score -= 100;
  });
  preferWords.forEach((word) => {
    if (text.includes(word)) score += 25;
  });
  if (text.includes("default")) score += 5;

  return score;
}

function getDeviceLabel(device, index) {
  return device.label || `麦克风 ${index + 1}`;
}

function pickPreferredInputDevice(devices) {
  if (!devices.length) return null;
  const ranked = [...devices].sort((a, b) => {
    const scoreDiff = scoreAudioInputLabel(b.label) - scoreAudioInputLabel(a.label);
    if (scoreDiff !== 0) return scoreDiff;
    return (a.label || "").length - (b.label || "").length;
  });
  return ranked[0];
}

function setMicSelectOptions(devices) {
  const previousValue = micSelect.value || "auto";
  micSelect.innerHTML = "";

  const autoOption = document.createElement("option");
  autoOption.value = "auto";
  autoOption.textContent = "自动选择（优先手机麦克风）";
  micSelect.appendChild(autoOption);

  devices.forEach((device, index) => {
    const option = document.createElement("option");
    option.value = device.deviceId;
    option.textContent = getDeviceLabel(device, index);
    micSelect.appendChild(option);
  });

  const hasPrevious = [...micSelect.options].some((opt) => opt.value === previousValue);
  micSelect.value = hasPrevious ? previousValue : "auto";
}

async function getAudioInputDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
    return [];
  }
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((item) => item.kind === "audioinput");
}

async function refreshAudioInputDevices(options = {}) {
  const { ensurePermission = false } = options;
  let tempStream;

  try {
    if (ensurePermission && !micStream) {
      tempStream = await getUserMediaCompat(buildMediaConstraints());
    }

    audioInputDevices = await getAudioInputDevices();
    setMicSelectOptions(audioInputDevices);
  } finally {
    if (tempStream) {
      tempStream.getTracks().forEach((track) => track.stop());
    }
  }
}

function getSelectedDeviceId() {
  if (!micSelect || micSelect.value === "auto") return null;
  return micSelect.value;
}

function getDeviceLabelById(deviceId) {
  const found = audioInputDevices.find((item) => item.deviceId === deviceId);
  return found ? found.label : "";
}

async function openPreferredMicStream() {
  const initialStream = await getUserMediaCompat(buildMediaConstraints());
  let resultStream = initialStream;
  let note = "";

  await refreshAudioInputDevices();

  const manualDeviceId = getSelectedDeviceId();
  const autoPreferred = pickPreferredInputDevice(audioInputDevices);
  const targetDeviceId = manualDeviceId || (autoPreferred && autoPreferred.deviceId);

  if (targetDeviceId && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    try {
      const targetedStream = await getUserMediaCompat(buildMediaConstraints(targetDeviceId));
      initialStream.getTracks().forEach((track) => track.stop());
      resultStream = targetedStream;
    } catch (error) {
      console.warn("无法强制切换到目标麦克风，已回退默认输入:", error);
      note = "（设备锁定失败，已回退默认输入）";
    }
  }

  const activeTrack = resultStream.getAudioTracks()[0];
  const settings = activeTrack && activeTrack.getSettings ? activeTrack.getSettings() : {};
  const activeId = settings.deviceId || targetDeviceId || "";
  const activeLabel = getDeviceLabelById(activeId) || activeTrack.label || "未知麦克风";

  return { stream: resultStream, activeLabel, note };
}

function updateGain() {
  const value = Number(gainRange.value);
  gainValue.textContent = `${value.toFixed(2)}x`;
  if (gainNode) {
    gainNode.gain.value = value;
  }
}

function drawMeter() {
  if (!analyserNode) return;

  const data = new Uint8Array(analyserNode.fftSize);
  analyserNode.getByteTimeDomainData(data);

  let sum = 0;
  for (let i = 0; i < data.length; i += 1) {
    const normalized = (data[i] - 128) / 128;
    sum += normalized * normalized;
  }
  const rms = Math.sqrt(sum / data.length);
  const percent = Math.min(100, rms * 300);
  meterBar.style.width = `${percent}%`;

  rafId = requestAnimationFrame(drawMeter);
}

async function startAmplifier() {
  startBtn.disabled = true;

  const legacyGetUserMedia = getLegacyGetUserMedia();
  if (!navigator.mediaDevices && !legacyGetUserMedia) {
    setStatus("当前浏览器不支持麦克风接口，请换 Chrome/Safari 最新版");
    startBtn.disabled = false;
    return;
  }

  if (!isSecureForMic() && !legacyGetUserMedia) {
    setStatus("当前是非 HTTPS 页面，浏览器已禁用麦克风。请用 HTTPS 域名访问");
    startBtn.disabled = false;
    return;
  }

  setStatus("正在请求麦克风权限...");

  try {
    const { stream, activeLabel, note } = await openPreferredMicStream();
    micStream = stream;

    audioContext = new window.AudioContext({ latencyHint: "interactive" });
    await audioContext.resume();

    micSource = audioContext.createMediaStreamSource(micStream);
    gainNode = audioContext.createGain();
    analyserNode = audioContext.createAnalyser();

    analyserNode.fftSize = 512;
    gainNode.gain.value = Number(gainRange.value);

    micSource.connect(gainNode);
    gainNode.connect(analyserNode);
    analyserNode.connect(audioContext.destination);

    stopBtn.disabled = false;
    setStatus(`扩音中（当前输入：${activeLabel}）${note}`);
    drawMeter();
  } catch (error) {
    console.error(error);
    if (error && error.name === "NotAllowedError") {
      setStatus("未授予麦克风权限，请在浏览器设置中允许后重试");
    } else if (error && error.name === "NotFoundError") {
      setStatus("未检测到可用麦克风设备");
    } else if (error && error.message === "BROWSER_NOT_SUPPORTED") {
      setStatus("浏览器不支持麦克风采集，请换 Chrome/Safari");
    } else {
      setStatus(`启动失败：${error.message || "请检查浏览器权限/HTTPS"}`);
    }
    startBtn.disabled = false;
  }
}

function stopAmplifier() {
  cancelAnimationFrame(rafId);
  meterBar.style.width = "0%";

  if (micSource) {
    micSource.disconnect();
    micSource = null;
  }

  if (gainNode) {
    gainNode.disconnect();
    gainNode = null;
  }

  if (analyserNode) {
    analyserNode.disconnect();
    analyserNode = null;
  }

  if (micStream) {
    micStream.getTracks().forEach((track) => track.stop());
    micStream = null;
  }

  if (audioContext) {
    audioContext.close();
    audioContext = null;
  }

  stopBtn.disabled = true;
  startBtn.disabled = false;
  setStatus("已停止");
}

async function handleRefreshDevices() {
  refreshDevicesBtn.disabled = true;
  try {
    await refreshAudioInputDevices({ ensurePermission: true });
    if (audioInputDevices.length) {
      setStatus("设备列表已刷新，可手动选择手机/内置麦克风");
    } else {
      setStatus("未读取到音频输入设备，请检查浏览器权限");
    }
  } catch (error) {
    console.error(error);
    setStatus(`刷新设备失败：${error.message || "请重试"}`);
  } finally {
    refreshDevicesBtn.disabled = false;
  }
}

gainRange.addEventListener("input", updateGain);
startBtn.addEventListener("click", startAmplifier);
stopBtn.addEventListener("click", stopAmplifier);
refreshDevicesBtn.addEventListener("click", handleRefreshDevices);

window.addEventListener("beforeunload", stopAmplifier);
updateGain();

if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
  micSelect.disabled = true;
  refreshDevicesBtn.disabled = true;
} else {
  refreshAudioInputDevices().catch(() => {});
  if (navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener("devicechange", () => {
      refreshAudioInputDevices().catch(() => {});
    });
  }
}
