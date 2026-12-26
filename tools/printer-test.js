"use strict";
(() => {
  const get = id => document.getElementById(id);
  const choose = get("choose"), send = get("send"), reset = get("reset");
  const spp = "00001101-0000-1000-8000-00805f9b34fb";
  const cutMode = get("cutMode"), cutOptions = get("cutOptions");
  const preference = "ehwa.printer-test.bluetooth-mode.v1";
  function isSpp(info) {
    return info.usbVendorId == null && [spp, "4353", "0x1101", "1101"]
      .includes(String(info.bluetoothServiceClassId).toLowerCase());
  }
  function remember(mode) {
    // Only save the output mode. Chrome manages actual port permissions.
    try {
      if (mode) localStorage.setItem(preference, mode);
      else localStorage.removeItem(preference);
    } catch { /* Selection still works in this tab without storage. */ }
  }
  // One fixed sample per click. Both cut commands feed to the blade and leave a centre tab.
  function sample(mode) {
    const text = new TextEncoder().encode(
      "\n         EHWA\n    CHROME PRINT TEST\n-----------------------\n" +
      "     TEST ONLY / 01\n      NOT AN ORDER\n-----------------------\n\n\n"
    );
    if (mode === "star") return Uint8Array.of(...text, 0x1b, 0x64, 3); // ESC d 3
    if (mode === "escpos") return Uint8Array.of(...text, 0x1d, 0x56, 66, 0); // GS V 66 0
    return Uint8Array.of(...text, 10, 10, 10);
  }
  function syncMode() {
    const cut = cutMode.value !== "none";
    send.textContent = cut ? "1장 출력 + 자동 커팅" : "테스트 1장 출력";
    get("cutHelp").hidden = !cut;
  }
  cutMode.onchange = syncMode;
  let selected = null;
  let busy = false;
  let restoring = true;
  let timer;
  function status(title, info, type = "") {
    get("titleState").textContent = title;
    get("titleState").parentElement.dataset.type = type;
    get("message").textContent = info;
  }
  function idle(title, info, type = "") {
    selected = null;
    busy = false;
    choose.disabled = false;
    choose.hidden = false;
    cutOptions.hidden = send.hidden = reset.hidden = true;
    status(title, info, type);
  }
  function start() {
    idle("프린터를 선택해 주세요", "목록에서 Star Micronics 또는 확인된 Star 프린터의 COM 포트만 선택하세요. 선택 후 출력 버튼을 눌러야 인쇄됩니다.");
  }
  function ready(port, title, message, type = "") {
    selected = port;
    busy = false;
    choose.hidden = true;
    syncMode();
    cutOptions.hidden = send.hidden = reset.hidden = false;
    cutMode.disabled = send.disabled = reset.disabled = false;
    status(title, message, type);
  }
  async function restoreSelection() {
    try {
      const mode = localStorage.getItem(preference);
      if (!["star", "escpos", "none"].includes(mode) || !serial.getPorts) return;
      const ports = await serial.getPorts();
      // SPP identifies a service, not a particular printer. Never guess between ports.
      if (!restoring) return;
      if (ports.length !== 1 || !isSpp(ports[0].getInfo())) {
        remember(null);
        return;
      }
      cutMode.value = mode;
      ready(ports[0], "블루투스 포트 선택 복원됨",
        "Chrome이 허용한 포트가 한 개예요. Star 프린터가 맞는지 확실하지 않으면 선택을 해제하고 다시 고르세요.");
    } catch { /* Keep the manual chooser available. */ }
  }
  const serial = navigator.serial;
  const policyBlocked = document.featurePolicy?.allowsFeature("serial") === false;
  get("diagnostic").textContent = [
    "Chrome " + (navigator.userAgent.match(/Chrome\/(\d+)/)?.[1] || "—"),
    "Web Serial " + (serial?.requestPort ? "지원" : "미지원"),
    "보안 연결 " + (isSecureContext ? "예" : "아니요")
  ].join(" · ");
  if (window.top !== window || !isSecureContext || !serial?.requestPort || policyBlocked) {
    choose.hidden = true;
    status("여기서는 포트를 열 수 없어요", "페어링한 기기에서 이 링크를 최신 Chrome의 새 탭으로 직접 여세요. 그래도 안 되면 시리얼 포트 권한과 브라우저 정책을 확인하세요.", "warn");
    return;
  }
  start();
  restoreSelection();
  reset.onclick = () => {
    if (busy) return;
    remember(null);
    cutMode.value = "star";
    start();
  };
  choose.onclick = async () => {
    if (busy || selected) return;
    restoring = false;
    remember(null);
    busy = true;
    choose.disabled = true;
    status("기기 선택 대기 중", "프린터가 확실하지 않으면 취소하세요.");
    try {
      // Unfiltered so Windows can also show paired printers assigned a COM port.
      const port = await serial.requestPort();
      const info = port.getInfo();
      if (info.usbVendorId != null || (info.bluetoothServiceClassId != null && !isSpp(info))) {
        idle("다른 포트가 선택됐어요", "블루투스 프린터의 시리얼 포트를 선택하세요. 아무것도 보내지 않았습니다.", "warn");
        return;
      }
      ready(port, isSpp(info) ? "블루투스 포트 선택됨" : "시리얼 포트 선택됨",
        "Star 프린터가 맞으면 출력 버튼을 누르세요. 다음 장부터는 다시 고를 필요가 없어요.");
    } catch (e) {
      if (e.name === "NotFoundError") {
        idle("선택한 프린터가 없어요", "목록이 비어 있었다면 이 기기와 페어링됐는지 확인하세요. 다른 기기나 앱이 프린터를 사용 중일 수도 있습니다.");
      } else {
        idle("선택할 수 없어요 · " + e.name, "Chrome의 시리얼 포트 권한과 근처 기기 권한을 확인하세요.", "warn");
      }
    }
  };
  serial.addEventListener("disconnect", event => {
    // Closing the last Bluetooth connection can itself raise a disconnect event.
    // Retain the selected port; only the next explicit tap will open it again.
    if (!busy && selected === event.target && !isSpp(selected.getInfo())) {
      idle("연결이 끊겼어요", "프린터 상태를 확인하고 다시 선택하세요.", "warn");
    }
  });
  send.onclick = async () => {
    if (!selected || busy) return;
    const port = selected;
    const mode = cutMode.value;
    busy = true;
    cutMode.disabled = send.disabled = reset.disabled = true;
    let opened = false, writer, attempted = false, sent = false, error;
    status("프린터 연결 중", "잠시 기다려 주세요.");
    timer = setTimeout(() => status("응답을 기다리고 있어요", "중복 출력을 막기 위해 자동으로 다시 보내지 않습니다. 프린터 상태를 확인하세요.", "warn"), 12000);
    try {
      await port.open({ baudRate: 9600, flowControl: "none" });
      opened = true;
      await new Promise(resolve => setTimeout(resolve, 200));
      if (!port.writable) throw new Error("Port unavailable");
      writer = port.writable.getWriter();
      status("샘플 전송 중", "영문 테스트 한 장을 보내고 있어요.");
      attempted = true;
      await writer.write(sample(mode));
      await writer.close();
      sent = true;
    } catch (e) {
      error = e;
    } finally {
      writer?.releaseLock();
      if (opened) {
        try { await port.close(); } catch (e) { error ??= e; }
      }
      clearTimeout(timer);
    }
    if (sent && !error) {
      if (isSpp(port.getInfo())) remember(mode);
      const check = mode === "none" ? "커팅 없이 출력만 요청했습니다."
        : "종이 가운데 한 점만 붙어 있으면 정상입니다.";
      ready(port, "전송 완료 · 종이를 확인하세요",
        check + " 다음 장은 같은 프린터로 출력됩니다.", "done");
    } else if (sent) {
      idle("전송 완료 · 연결 종료 확인 필요", "종이를 먼저 확인하고 탭을 닫아 주세요. 자동으로 다시 보내지 않습니다.", "warn");
    } else if (attempted) {
      idle("출력 확인 필요 · " + error.name, "일부 내용이 이미 전송됐을 수 있어요. 종이를 먼저 확인한 뒤 필요하면 다시 선택하세요.", "warn");
    } else if (!opened && error.name === "NetworkError") {
      ready(port, "연결 실패 · 프린터를 확인하세요", "전원과 다른 앱의 연결 상태를 확인한 뒤 다시 출력하세요. 프린터를 바꾸려면 선택을 해제하세요.", "warn");
    } else {
      remember(null);
      idle("연결 실패 · " + error.name, "이 기기와의 페어링과 다른 앱의 연결 상태를 확인하세요. COM 포트를 선택했다면 발신용인지 확인하세요.", "warn");
    }
  };
})();
