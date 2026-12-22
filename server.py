#!/usr/bin/env python3
"""
Local System Specs & Live Telemetry Dashboard Server.
Zero external dependencies — uses only Python 3 stdlib + macOS CLI tools.
Binds strictly to 127.0.0.1.
"""

from __future__ import annotations

import json
import mimetypes
import os
import platform
import plistlib
import re
import socket
import subprocess
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

BASE_DIR = Path(__file__).resolve().parent
PORT = int(os.environ.get("PORT", "8765"))


def run_cmd(cmd: list[str], timeout: float = 8.0) -> str:
    """Run a command safely and return stdout as UTF-8 text."""
    try:
        res = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return res.stdout or ""
    except (subprocess.SubprocessError, OSError):
        return ""


def run_cmd_bytes(cmd: list[str], timeout: float = 12.0) -> bytes:
    try:
        res = subprocess.run(
            cmd,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        return res.stdout or b""
    except (subprocess.SubprocessError, OSError):
        return b""


def run_profiler_json(data_types: list[str], timeout: float = 18.0) -> dict[str, Any]:
    out = run_cmd(["system_profiler", "-json", *data_types], timeout=timeout)
    if not out.strip():
        return {}
    try:
        return json.loads(out)
    except json.JSONDecodeError:
        return {}


def sysctl_val(key: str) -> str:
    return run_cmd(["sysctl", "-n", key], timeout=2.0).strip()


def to_signed_64(val: int) -> int:
    if isinstance(val, int) and val >= (1 << 63):
        return val - (1 << 64)
    return val


def parse_battery_ioreg() -> dict[str, Any]:
    raw = run_cmd_bytes(["ioreg", "-r", "-n", "AppleSmartBattery", "-a", "-l"], timeout=4.0)
    if not raw:
        return {}
    try:
        items = plistlib.loads(raw)
        if isinstance(items, list) and items:
            return items[0]
        if isinstance(items, dict):
            return items
    except Exception:
        pass
    return {}


def parse_gpu_ioreg() -> dict[str, Any]:
    raw = run_cmd_bytes(["ioreg", "-r", "-d", "1", "-c", "IOAccelerator", "-a"], timeout=4.0)
    if not raw:
        return {}
    try:
        items = plistlib.loads(raw)
        if isinstance(items, list) and items:
            return items[0]
    except Exception:
        pass
    return {}


def parse_nvme_ioreg() -> dict[str, Any]:
    out = run_cmd(["ioreg", "-r", "-c", "AppleNVMeController"], timeout=3.0)
    info: dict[str, Any] = {}
    for key in ("Model Number", "Firmware Revision", "NVMe Revision Supported", "Serial Number"):
        m = re.search(rf'"{re.escape(key)}"\s*=\s*"([^"]+)"', out)
        if m:
            info[key] = m.group(1).strip()
    return info


def get_thermal_warnings() -> dict[str, Any]:
    out = run_cmd(["pmset", "-g", "therm"], timeout=3.0).strip()
    lines = [ln.strip() for ln in out.splitlines() if ln.strip()]
    return {
        "raw": lines,
        "thermal_warning": "None" if any("No thermal warning" in l for l in lines) else (lines[0] if lines else "Unknown"),
        "performance_warning": "None" if any("No performance warning" in l for l in lines) else "Active",
        "cpu_power_status": "Normal" if any("No CPU power status" in l for l in lines) else "Check log",
    }


def get_battery_live() -> dict[str, Any]:
    pm_batt = run_cmd(["pmset", "-g", "batt"], timeout=3.0).strip()
    batt = parse_battery_ioreg()
    bdata = batt.get("BatteryData") if isinstance(batt.get("BatteryData"), dict) else {}
    pt = batt.get("PowerTelemetryData") if isinstance(batt.get("PowerTelemetryData"), dict) else {}
    life = bdata.get("LifetimeData") if isinstance(bdata.get("LifetimeData"), dict) else {}

    # Temperature on AppleSmartBattery is in centi-Celsius (e.g. 3589 -> 35.89 C)
    temp_raw = bdata.get("Temperature") or batt.get("Temperature")
    temp_c = round(temp_raw / 100.0, 2) if isinstance(temp_raw, (int, float)) and temp_raw > 0 else None

    vtemp_raw = bdata.get("VirtualTemperature")
    vtemp_c = round(vtemp_raw / 100.0, 2) if isinstance(vtemp_raw, (int, float)) and vtemp_raw > 0 else None

    avg_t = life.get("AverageTemperature")
    min_t = life.get("MinimumTemperature")
    max_t = life.get("MaximumTemperature")

    design_cap = bdata.get("DesignCapacity") or batt.get("DesignCapacity")
    raw_max_cap = bdata.get("AppleRawMaxCapacity") or batt.get("AppleRawMaxCapacity")
    nominal_cap = bdata.get("NominalChargeCapacity") or batt.get("NominalChargeCapacity")
    current_cap_mah = bdata.get("AppleRawCurrentCapacity") or batt.get("AppleRawCurrentCapacity")
    pct = batt.get("CurrentCapacity")
    cycle_count = batt.get("CycleCount") or bdata.get("CycleCount")
    design_cycles = batt.get("DesignCycleCount9C", 1000)

    health_pct = None
    if isinstance(raw_max_cap, (int, float)) and isinstance(design_cap, (int, float)) and design_cap > 0:
        health_pct = round(min(100.0, (raw_max_cap / design_cap) * 100.0), 1)
    nominal_health_pct = None
    if isinstance(nominal_cap, (int, float)) and isinstance(design_cap, (int, float)) and design_cap > 0:
        nominal_health_pct = round(min(100.0, (nominal_cap / design_cap) * 100.0), 1)

    voltage_mv = batt.get("Voltage") or bdata.get("Voltage")
    amperage_ma = to_signed_64(batt.get("InstantAmperage")) if isinstance(batt.get("InstantAmperage"), int) else None
    batt_power_mw = to_signed_64(pt.get("BatteryPower")) if isinstance(pt.get("BatteryPower"), int) else None
    sys_load_mw = to_signed_64(pt.get("SystemLoad")) if isinstance(pt.get("SystemLoad"), int) else None
    sys_power_in_mw = to_signed_64(pt.get("SystemPowerIn")) if isinstance(pt.get("SystemPowerIn"), int) else None

    if batt_power_mw is None and voltage_mv is not None and amperage_ma is not None:
        batt_power_mw = int((voltage_mv * amperage_ma) / 1000)

    time_remaining = None
    m_time = re.search(r"(\d+:\d+)\s+remaining", pm_batt)
    if m_time:
        time_remaining = m_time.group(1)
    elif "charged" in pm_batt.lower():
        time_remaining = "Fully Charged"

    power_source = "AC Power" if batt.get("ExternalConnected") else "Battery Power"
    is_charging = bool(batt.get("IsCharging"))

    return {
        "present": bool(batt),
        "percent": pct,
        "power_source": power_source,
        "is_charging": is_charging,
        "external_connected": bool(batt.get("ExternalConnected")),
        "time_remaining": time_remaining,
        "cycle_count": cycle_count,
        "design_cycle_count": design_cycles,
        "health_percent": health_pct,
        "nominal_health_percent": nominal_health_pct,
        "design_capacity_mah": design_cap,
        "max_capacity_mah": raw_max_cap,
        "nominal_capacity_mah": nominal_cap,
        "current_capacity_mah": current_cap_mah,
        "voltage_v": round(voltage_mv / 1000.0, 3) if isinstance(voltage_mv, (int, float)) else None,
        "amperage_ma": amperage_ma,
        "battery_power_w": round(batt_power_mw / 1000.0, 2) if isinstance(batt_power_mw, (int, float)) else None,
        "system_load_w": round(sys_load_mw / 1000.0, 2) if isinstance(sys_load_mw, (int, float)) else None,
        "system_power_in_w": round(sys_power_in_mw / 1000.0, 2) if isinstance(sys_power_in_mw, (int, float)) else None,
        "temperature_c": temp_c,
        "virtual_temperature_c": vtemp_c,
        "lifetime_temp_avg_c": round(avg_t / 10.0, 1) if isinstance(avg_t, (int, float)) else None,
        "lifetime_temp_min_c": min_t if isinstance(min_t, (int, float)) else None,
        "lifetime_temp_max_c": max_t if isinstance(max_t, (int, float)) else None,
        "total_operating_hours": life.get("TotalOperatingTime"),
        "serial": bdata.get("Serial"),
        "pmset_line": pm_batt,
        "min_pack_voltage_v": round(life.get("MinimumPackVoltage") / 1000.0, 3) if isinstance(life.get("MinimumPackVoltage"), (int, float)) else None,
        "max_pack_voltage_v": round(life.get("MaximumPackVoltage") / 1000.0, 3) if isinstance(life.get("MaximumPackVoltage"), (int, float)) else None,
        "max_charge_current_ma": life.get("MaximumChargeCurrent"),
        "max_discharge_current_ma": to_signed_64(life.get("MaximumDischargeCurrent")) if isinstance(life.get("MaximumDischargeCurrent"), int) else None,
    }


def get_cpu_usage() -> dict[str, Any]:
    out = run_cmd(["top", "-l", "1", "-n", "0"], timeout=4.0)
    user_pct = sys_pct = idle_pct = None
    m = re.search(r"CPU usage:\s*([\d.]+)% user,\s*([\d.]+)% sys,\s*([\d.]+)% idle", out)
    if m:
        user_pct = float(m.group(1))
        sys_pct = float(m.group(2))
        idle_pct = float(m.group(3))
    total_pct = round(100.0 - idle_pct, 1) if idle_pct is not None else None

    load_raw = sysctl_val("vm.loadavg")
    loads = [float(x) for x in re.findall(r"[\d.]+", load_raw)][:3]

    boot_raw = sysctl_val("kern.boottime")
    boot_ts = None
    m_boot = re.search(r"sec\s*=\s*(\d+)", boot_raw)
    if m_boot:
        boot_ts = int(m_boot.group(1))
    uptime_s = int(time.time() - boot_ts) if boot_ts else None

    return {
        "user_pct": user_pct,
        "sys_pct": sys_pct,
        "idle_pct": idle_pct,
        "total_pct": total_pct,
        "load_avg": loads,
        "boot_timestamp": boot_ts,
        "boot_iso": datetime.fromtimestamp(boot_ts).strftime("%Y-%m-%d %H:%M:%S") if boot_ts else None,
        "uptime_seconds": uptime_s,
    }


def get_gpu_live() -> dict[str, Any]:
    gpu = parse_gpu_ioreg()
    stats = gpu.get("PerformanceStatistics") if isinstance(gpu.get("PerformanceStatistics"), dict) else {}
    return {
        "model": gpu.get("model"),
        "device_utilization_pct": stats.get("Device Utilization %"),
        "renderer_utilization_pct": stats.get("Renderer Utilization %"),
        "tiler_utilization_pct": stats.get("Tiler Utilization %"),
        "in_use_memory_bytes": stats.get("In use system memory"),
        "alloc_memory_bytes": stats.get("Alloc system memory"),
        "driver_memory_bytes": stats.get("In use system memory (driver)"),
        "pb_size_bytes": stats.get("Allocated PB Size"),
        "recovery_count": stats.get("recoveryCount"),
        "split_scene_count": stats.get("SplitSceneCount"),
    }


def get_memory_live() -> dict[str, Any]:
    total_bytes = int(sysctl_val("hw.memsize") or "0")
    out = run_cmd(["vm_stat"], timeout=3.0)
    page_size = 16384
    m_ps = re.search(r"page size of (\d+) bytes", out)
    if m_ps:
        page_size = int(m_ps.group(1))

    pages: dict[str, int] = {}
    for line in out.splitlines():
        if ":" not in line:
            continue
        k, v = line.split(":", 1)
        m_num = re.search(r"(\d+)", v.replace(".", ""))
        if m_num:
            pages[k.strip()] = int(m_num.group(1))

    free_p = pages.get("Pages free", 0)
    active_p = pages.get("Pages active", 0)
    inactive_p = pages.get("Pages inactive", 0)
    spec_p = pages.get("Pages speculative", 0)
    wired_p = pages.get("Pages wired down", 0)
    compressed_p = pages.get("Pages occupied by compressor", 0)
    purgeable_p = pages.get("Pages purgeable", 0)
    cached_files_p = pages.get("File-backed pages", 0)

    active_b = active_p * page_size
    wired_b = wired_p * page_size
    compressed_b = compressed_p * page_size
    inactive_b = inactive_p * page_size
    free_b = (free_p + spec_p) * page_size
    cached_b = (cached_files_p if cached_files_p else purgeable_p) * page_size
    app_used_b = active_b + wired_b + compressed_b

    swap_raw = sysctl_val("vm.swapusage")
    swap: dict[str, str] = {}
    for key in ("total", "used", "free"):
        m = re.search(rf"{key}\s*=\s*([\d.]+\s*[A-Z]+)", swap_raw)
        if m:
            swap[key] = m.group(1)

    used_pct = round((app_used_b / total_bytes) * 100.0, 1) if total_bytes > 0 else 0.0
    pressure = "Nominal"
    if used_pct >= 88:
        pressure = "High"
    elif used_pct >= 72:
        pressure = "Moderate"

    return {
        "total_bytes": total_bytes,
        "page_size": page_size,
        "used_bytes": app_used_b,
        "used_pct": used_pct,
        "active_bytes": active_b,
        "wired_bytes": wired_b,
        "compressed_bytes": compressed_b,
        "inactive_bytes": inactive_b,
        "free_bytes": free_b,
        "cached_bytes": cached_b,
        "purgeable_bytes": purgeable_p * page_size,
        "pressure": pressure,
        "swap": swap,
        "pageins": pages.get("Pageins", 0),
        "pageouts": pages.get("Pageouts", 0),
        "swapins": pages.get("Swapins", 0),
        "swapouts": pages.get("Swapouts", 0),
    }


def get_disks_live() -> list[dict[str, Any]]:
    out = run_cmd(["df", "-k"], timeout=3.0)
    disks: list[dict[str, Any]] = []
    seen_mounts: set[str] = set()
    for line in out.splitlines()[1:]:
        parts = line.split(None, 8)
        if len(parts) < 9:
            continue
        fs, blocks, used, avail, cap, *_rest = parts
        mount = parts[8]
        if not fs.startswith("/dev/"):
            continue
        if mount in seen_mounts or mount.startswith("/System/Volumes/VM") or mount.startswith("/System/Volumes/Preboot") or mount.startswith("/System/Volumes/Update") or mount.startswith("/System/Volumes/xarts") or mount.startswith("/System/Volumes/iSCPreboot") or mount.startswith("/System/Volumes/Hardware"):
            continue
        seen_mounts.add(mount)
        try:
            total_b = int(blocks) * 1024
            used_b = int(used) * 1024
            avail_b = int(avail) * 1024
            used_pct = round((used_b / total_b) * 100.0, 1) if total_b > 0 else 0.0
        except ValueError:
            continue
        disks.append({
            "device": fs,
            "mount": mount,
            "total_bytes": total_b,
            "used_bytes": used_b,
            "avail_bytes": avail_b,
            "used_pct": used_pct,
        })
    return disks


class NetworkSampler:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.last_time: float | None = None
        self.last_bytes: dict[str, tuple[int, int]] = {}

    def sample(self) -> dict[str, Any]:
        out = run_cmd(["netstat", "-ibn"], timeout=3.0)
        iface_totals: dict[str, tuple[int, int]] = {}
        for line in out.splitlines()[1:]:
            parts = line.split()
            if len(parts) < 10:
                continue
            name = parts[0]
            if not parts[2].startswith("<Link#"):
                continue
            try:
                ibytes = int(parts[6])
                obytes = int(parts[9])
            except ValueError:
                continue
            iface_totals[name] = (ibytes, obytes)

        now = time.time()
        rates: dict[str, dict[str, float]] = {}
        total_rx_bps = 0.0
        total_tx_bps = 0.0
        with self.lock:
            if self.last_time is not None and (now - self.last_time) > 0.2:
                dt = now - self.last_time
                for name, (ib, ob) in iface_totals.items():
                    if name in self.last_bytes:
                        pib, pob = self.last_bytes[name]
                        rx = max(0.0, (ib - pib) / dt)
                        tx = max(0.0, (ob - pob) / dt)
                        rates[name] = {"rx_bps": round(rx, 1), "tx_bps": round(tx, 1)}
                        if not name.startswith("lo"):
                            total_rx_bps += rx
                            total_tx_bps += tx
            self.last_time = now
            self.last_bytes = iface_totals

        totals = {
            name: {"rx_bytes": ib, "tx_bytes": ob}
            for name, (ib, ob) in iface_totals.items()
        }
        return {
            "total_rx_bps": round(total_rx_bps, 1),
            "total_tx_bps": round(total_tx_bps, 1),
            "interfaces": totals,
            "rates": rates,
        }


NET_SAMPLER = NetworkSampler()


def get_top_processes(limit: int = 18) -> list[dict[str, Any]]:
    out = run_cmd(["ps", "-Ao", "pid,pcpu,pmem,rss,user,comm", "-r"], timeout=3.0)
    procs: list[dict[str, Any]] = []
    for line in out.splitlines()[1 : limit + 1]:
        parts = line.split(None, 5)
        if len(parts) < 6:
            continue
        pid_s, cpu_s, mem_s, rss_s, user, comm = parts
        name = os.path.basename(comm.strip())
        try:
            procs.append({
                "pid": int(pid_s),
                "cpu_pct": float(cpu_s),
                "mem_pct": float(mem_s),
                "rss_bytes": int(rss_s) * 1024,
                "user": user,
                "name": name,
                "path": comm.strip(),
            })
        except ValueError:
            continue
    return procs


def get_network_interfaces_static() -> list[dict[str, Any]]:
    out = run_cmd(["ifconfig"], timeout=3.0)
    interfaces: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    for line in out.splitlines():
        if line and not line[0].isspace() and ":" in line:
            if current:
                interfaces.append(current)
            name = line.split(":", 1)[0].strip()
            m_mtu = re.search(r"mtu\s+(\d+)", line)
            current = {
                "name": name,
                "mtu": int(m_mtu.group(1)) if m_mtu else None,
                "ipv4": [],
                "ipv6": [],
                "mac": None,
                "status": "unknown",
            }
        elif current is not None:
            s = line.strip()
            if s.startswith("inet "):
                parts = s.split()
                if len(parts) >= 2:
                    current["ipv4"].append(parts[1])
            elif s.startswith("inet6 "):
                parts = s.split()
                if len(parts) >= 2:
                    current["ipv6"].append(parts[1].split("%")[0])
            elif s.startswith("ether "):
                parts = s.split()
                if len(parts) >= 2:
                    current["mac"] = parts[1]
            elif s.startswith("status:"):
                current["status"] = s.split(":", 1)[1].strip()
    if current:
        interfaces.append(current)
    return [i for i in interfaces if i["ipv4"] or i["status"] == "active" or i["name"] in ("en0", "lo0")]


def get_wifi_summary() -> dict[str, Any]:
    out = run_cmd(["ipconfig", "getsummary", "en0"], timeout=3.0)
    info: dict[str, str] = {}
    for line in out.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            k = k.strip()
            v = v.strip()
            if k in ("LinkStatusActive", "Security", "SSID", "BSSID", "InterfaceType", "DHCPMessageType"):
                info[k] = v
    return info


class StaticCache:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.data: dict[str, Any] | None = None
        self.collected_at: float = 0.0

    def get(self, force: bool = False) -> dict[str, Any]:
        with self.lock:
            if not force and self.data is not None and (time.time() - self.collected_at) < 300:
                return self.data

        data = self._collect()
        with self.lock:
            self.data = data
            self.collected_at = time.time()
        return data

    def _collect(self) -> dict[str, Any]:
        prof = run_profiler_json([
            "SPHardwareDataType",
            "SPDisplaysDataType",
            "SPMemoryDataType",
            "SPStorageDataType",
            "SPAudioDataType",
            "SPBluetoothDataType",
            "SPUSBDataType",
            "SPPowerDataType",
        ])

        hw_list = prof.get("SPHardwareDataType", [])
        hw = hw_list[0] if hw_list else {}

        gpu_list = prof.get("SPDisplaysDataType", [])
        gpu = gpu_list[0] if gpu_list else {}
        displays = gpu.get("spdisplays_ndrvs", []) if isinstance(gpu, dict) else []

        mem_list = prof.get("SPMemoryDataType", [])
        mem = mem_list[0] if mem_list else {}

        storage = prof.get("SPStorageDataType", [])
        audio_groups = prof.get("SPAudioDataType", [])
        audio_devices = []
        for g in audio_groups:
            if isinstance(g, dict) and isinstance(g.get("_items"), list):
                audio_devices.extend(g["_items"])

        bt_list = prof.get("SPBluetoothDataType", [])
        bt = bt_list[0] if bt_list else {}

        usb_items = prof.get("SPUSBDataType", [])

        power_list = prof.get("SPPowerDataType", [])
        power_info: dict[str, Any] = {}
        for item in power_list:
            if isinstance(item, dict) and item.get("_name") == "spbattery_information":
                power_info["battery"] = item
            elif isinstance(item, dict) and item.get("_name") == "sppower_ac_charger_information":
                power_info["charger"] = item

        # CPU topology from sysctl
        cpu_topology = {
            "brand": sysctl_val("machdep.cpu.brand_string") or hw.get("chip_type") or "Apple Silicon",
            "total_cores": int(sysctl_val("hw.ncpu") or "0"),
            "physical_cores": int(sysctl_val("hw.physicalcpu") or "0"),
            "logical_cores": int(sysctl_val("hw.logicalcpu") or "0"),
            "perf_level0": {
                "name": sysctl_val("hw.perflevel0.name") or "Performance",
                "cores": int(sysctl_val("hw.perflevel0.physicalcpu") or "0"),
                "l1i_bytes": int(sysctl_val("hw.perflevel0.l1icachesize") or "0"),
                "l1d_bytes": int(sysctl_val("hw.perflevel0.l1dcachesize") or "0"),
                "l2_bytes": int(sysctl_val("hw.perflevel0.l2cachesize") or "0"),
                "cpus_per_l2": int(sysctl_val("hw.perflevel0.cpusperl2") or "0"),
            },
            "perf_level1": {
                "name": sysctl_val("hw.perflevel1.name") or "Efficiency",
                "cores": int(sysctl_val("hw.perflevel1.physicalcpu") or "0"),
                "l1i_bytes": int(sysctl_val("hw.perflevel1.l1icachesize") or "0"),
                "l1d_bytes": int(sysctl_val("hw.perflevel1.l1dcachesize") or "0"),
                "l2_bytes": int(sysctl_val("hw.perflevel1.l2cachesize") or "0"),
                "cpus_per_l2": int(sysctl_val("hw.perflevel1.cpusperl2") or "0"),
            },
        }

        sw_vers = {}
        for line in run_cmd(["sw_vers"], timeout=2.0).splitlines():
            if ":" in line:
                k, v = line.split(":", 1)
                sw_vers[k.strip()] = v.strip()

        sip_status = run_cmd(["csrutil", "status"], timeout=2.0).strip().rstrip(".")
        fv_status = run_cmd(["fdesetup", "status"], timeout=2.0).strip().rstrip(".")
        tz = run_cmd(["readlink", "/etc/localtime"], timeout=2.0).strip()
        if "/zoneinfo/" in tz:
            tz = tz.split("/zoneinfo/", 1)[1]

        os_info = {
            "product_name": sw_vers.get("ProductName", "macOS"),
            "product_version": sw_vers.get("ProductVersion", platform.mac_ver()[0]),
            "build_version": sw_vers.get("BuildVersion", ""),
            "kernel": run_cmd(["uname", "-srm"], timeout=2.0).strip(),
            "kernel_full": run_cmd(["uname", "-a"], timeout=2.0).strip(),
            "architecture": platform.machine(),
            "hostname": socket.gethostname(),
            "computer_name": run_cmd(["scutil", "--get", "ComputerName"], timeout=2.0).strip() or socket.gethostname(),
            "local_hostname": run_cmd(["scutil", "--get", "LocalHostName"], timeout=2.0).strip(),
            "user": os.environ.get("USER", ""),
            "shell": os.environ.get("SHELL", ""),
            "timezone": tz or time.tzname[0],
            "sip": sip_status or "Unknown",
            "filevault": fv_status or "Unknown",
            "python_version": platform.python_version(),
        }

        return {
            "collected_at": datetime.now().isoformat(timespec="seconds"),
            "hardware": {
                "model_name": hw.get("machine_name", "Mac"),
                "model_identifier": hw.get("machine_model", ""),
                "model_number": hw.get("model_number", ""),
                "chip": hw.get("chip_type", cpu_topology["brand"]),
                "number_processors": hw.get("number_processors", ""),
                "memory": hw.get("physical_memory", ""),
                "boot_rom_version": hw.get("boot_rom_version", ""),
                "os_loader_version": hw.get("os_loader_version", ""),
                "serial_number": hw.get("serial_number", ""),
                "hardware_uuid": hw.get("platform_UUID", ""),
                "provisioning_udid": hw.get("provisioning_UDID", ""),
                "activation_lock_status": hw.get("activation_lock_status", ""),
            },
            "cpu": cpu_topology,
            "gpu": {
                "model": gpu.get("sppci_model", ""),
                "cores": gpu.get("sppci_cores", ""),
                "vendor": gpu.get("spdisplays_vendor", ""),
                "bus": gpu.get("sppci_bus", ""),
                "metal_support": gpu.get("spdisplays_metal", ""),
                "displays": displays,
            },
            "memory": {
                "total": mem.get("SPMemoryDataType", hw.get("physical_memory", "")),
                "dimm_type": mem.get("dimm_type", ""),
                "manufacturer": mem.get("dimm_manufacturer", ""),
                "total_bytes": int(sysctl_val("hw.memsize") or "0"),
            },
            "storage": storage,
            "nvme": parse_nvme_ioreg(),
            "audio": audio_devices,
            "bluetooth": bt,
            "usb": usb_items,
            "power": power_info,
            "network_interfaces": get_network_interfaces_static(),
            "wifi": get_wifi_summary(),
            "os": os_info,
        }


STATIC_CACHE = StaticCache()


def get_live_payload() -> dict[str, Any]:
    return {
        "timestamp": time.time(),
        "iso_time": datetime.now().strftime("%H:%M:%S"),
        "cpu": get_cpu_usage(),
        "gpu": get_gpu_live(),
        "memory": get_memory_live(),
        "battery": get_battery_live(),
        "thermals": get_thermal_warnings(),
        "disks": get_disks_live(),
        "network": NET_SAMPLER.sample(),
        "processes": get_top_processes(18),
    }


class DashboardHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        # Quiet request logging
        return

    def _send_json(self, payload: dict[str, Any], status: int = 200) -> None:
        body = json.dumps(payload, default=str).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, path: Path) -> None:
        if not path.is_file():
            self.send_error(404, "Not found")
            return
        ctype, _ = mimetypes.guess_type(str(path))
        if path.suffix == ".js":
            ctype = "application/javascript; charset=utf-8"
        elif path.suffix == ".css":
            ctype = "text/css; charset=utf-8"
        elif path.suffix == ".html":
            ctype = "text/html; charset=utf-8"
        data = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype or "application/octet-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        if path == "/api/static":
            force = qs.get("refresh", ["0"])[0] == "1"
            self._send_json(STATIC_CACHE.get(force=force))
            return
        if path == "/api/live":
            self._send_json(get_live_payload())
            return
        if path == "/api/all":
            force = qs.get("refresh", ["0"])[0] == "1"
            self._send_json({
                "static": STATIC_CACHE.get(force=force),
                "live": get_live_payload(),
            })
            return

        if path in ("/", "/index.html"):
            self._send_file(BASE_DIR / "index.html")
            return
        safe_name = path.lstrip("/")
        if safe_name in ("styles.css", "app.js"):
            self._send_file(BASE_DIR / safe_name)
            return
        self.send_error(404, "Not found")


def main() -> None:
    # Warm up static cache & network sampler before accepting requests
    print(f"Collecting system specifications...")
    STATIC_CACHE.get(force=True)
    NET_SAMPLER.sample()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), DashboardHandler)
    print(f"System Specs Dashboard running at http://127.0.0.1:{PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
        server.server_close()


if __name__ == "__main__":
    main()
