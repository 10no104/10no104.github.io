"use strict";
(() => {
  const get = id => document.getElementById(id);
  const choose = get("choose"), send = get("send"), reset = get("reset");
  const spp = "00001101-0000-1000-8000-00805f9b34fb";
  // Only plain text and LF. No order data, cutter, drawer, or configuration commands.
  const sample = new TextEncoder().encode(
    "\n         EHWA\n    CHROME PRINT TEST\n-----------------------\n" +
    "     TEST ONLY / 01\n      NOT AN ORDER\n-----------------------\n\n\n\n\n\n"
  );
  let selected = null;
  let busy = false;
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
    send.hidden = reset.hidden = true;
    status(title, info, type);
  }
  function start() {
    idle("프린터를 선택해 주세요", "목록에서 Star Micronics 또는 확인된 Star 프린터의 COM 포트만 선택하세요. 선택 후 출력 버튼을 눌러야 인쇄됩니다.");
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
  reset.onclick = start;
  choose.onclick = async () => {
    if (busy || selected) return;
    busy = true;
    choose.disabled = true;
    status("기기 선택 대기 중", "프린터가 확실하지 않으면 취소하세요.");
    try {
      // Unfiltered so Windows can also show paired printers assigned a COM port.
      const port = await serial.requestPort();
      const info = port.getInfo();
      const service = info.bluetoothServiceClassId;
      if (info.usbVendorId != null || (service != null &&
          ![spp, "4353", "0x1101", "1101"].includes(String(service).toLowerCase()))) {
        idle("다른 포트가 선택됐어요", "블루투스 프린터의 시리얼 포트를 선택하세요. 아무것도 보내지 않았습니다.", "warn");
        return;
      }
      selected = port;
      busy = false;
      choose.hidden = true;
      send.hidden = reset.hidden = false;
      send.disabled = reset.disabled = false;
      status(service ? "블루투스 포트 선택됨" : "시리얼 포트 선택됨",
        "Star 프린터를 선택한 게 맞으면 아래 버튼을 누르세요. 전송 후 연결은 자동으로 닫힙니다.");
    } catch (e) {
      if (e.name === "NotFoundError") {
        idle("선택한 프린터가 없어요", "목록이 비어 있었다면 이 기기와 페어링됐는지 확인하세요. 다른 기기나 앱이 프린터를 사용 중일 수도 있습니다.");
      } else {
        idle("선택할 수 없어요 · " + e.name, "Chrome의 시리얼 포트 권한과 근처 기기 권한을 확인하세요.", "warn");
      }
    }
  };
  serial.addEventListener("disconnect", event => {
    if (!busy && selected === event.target) idle("연결이 끊겼어요", "프린터 상태를 확인하고 다시 선택하세요.", "warn");
  });
  send.onclick = async () => {
    if (!selected || busy) return;
    const port = selected;
    busy = true;
    send.disabled = reset.disabled = true;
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
      await writer.write(sample);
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
    if (sent) {
      idle("전송 완료 · 종이를 확인하세요", "종이에 EHWA와 CHROME PRINT TEST가 선명하게 나오면 성공입니다." +
        (error ? " 연결 종료를 확인할 수 없어 탭을 닫아 주세요." : " 출력 확인 전에는 다시 보내지 마세요."), "done");
      choose.textContent = "프린터 다시 선택";
    } else if (attempted) {
      idle("출력 확인 필요 · " + error.name, "일부 내용이 이미 전송됐을 수 있어요. 종이를 먼저 확인한 뒤 필요하면 다시 선택하세요.", "warn");
    } else {
      idle("연결 실패 · " + error.name, "이 기기와의 페어링과 다른 앱의 연결 상태를 확인하세요. COM 포트를 선택했다면 발신용인지 확인하세요.", "warn");
    }
  };
})();
