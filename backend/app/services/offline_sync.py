"""离线同步领域服务：真实实现离线队列，处理断网回传数据。

支持可回滚登记凭据：客户端每条离线记录携带稳定凭据（_cred），
服务端按凭据幂等受理并返回签收回条（receipts）；同一登记编号的
观测只保留一条正式记录，旧格式重交不会产生第二份。"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from app.services.base import BaseModuleService
from app.store import store

# 签收台账模块：记录每张已受理凭据指向的正式记录，供重交去重与签收核对。
RECEIPT_MODULE = "sync_receipt"


class OfflineSyncService(BaseModuleService):
    MODULE = "offline_sync"
    ENTITY = "同步队列"
    OPERATION_TERM = "触发同步"
    ACTION_HOLD = None
    LIST_FIELDS = ["同步类型", "数据条数", "创建时间", "完成时间", "登记编号", "负责人", "生效版本", "备注说明"]
    REQUIRED_FIELDS = ["同步类型", "数据条数", "创建时间"]
    STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
    ACTION_RULES = {"触发同步": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}
    NEGATIVE_ACTIONS = ["撤回记录"]

    def receive_offline_batch(self, batch_data: list[dict[str, Any]]) -> dict[str, Any]:
        """接收离线批量数据：按模块分类暂存，逐条写入目标模块。

        幂等约定：
        - 凭据（_cred）已受理过的条目直接回 duplicate 回条，指向首次正式记录；
        - 同模块同登记编号的观测视为同一次，只保留一条正式记录；
        - 登记编号、时间、数量、备注等身份字段原样落库，不做改写。
        """
        store.ensure_module(RECEIPT_MODULE)
        now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        results: dict[str, Any] = {
            "received": len(batch_data), "synced": 0, "failed": 0,
            "accepted": 0, "duplicated": 0, "errors": [], "receipts": [],
        }

        ledger = {
            str(row.get("cred")): row
            for row in store.rows(RECEIPT_MODULE)
            if row.get("cred")
        }
        ledger_additions: list[dict[str, Any]] = []
        cross_links: list[tuple[str, int, Any]] = []
        pending_by_module: dict[str, list[tuple[dict[str, Any], str, str]]] = {}

        def emit_receipt(cred: str, result: str, entry_id: Any, reg_no: str,
                         module_name: str, *, remember: bool = True) -> None:
            results["receipts"].append({
                "cred": cred or None, "result": result,
                "entry_id": entry_id, "reg_no": reg_no, "module": module_name,
            })
            if remember and cred:
                ledger_additions.append({
                    "cred": cred, "module": module_name, "entry_id": entry_id,
                    "reg_no": reg_no, "result": result, "accepted_at": now,
                })

        # 先按凭据台账过滤已受理条目，其余按模块分组
        for item in batch_data:
            module_name = item.get("_module", "")
            cred = str(item.get("_cred") or "").strip()
            reg_no = str(item.get("登记编号") or "").strip()
            if not module_name:
                results["failed"] += 1
                results["errors"].append("缺少 _module 字段")
                emit_receipt(cred, "failed", None, reg_no, module_name, remember=False)
                continue
            if module_name not in store.module_names():
                results["failed"] += 1
                results["errors"].append(f"未知模块 {module_name}")
                emit_receipt(cred, "failed", None, reg_no, module_name, remember=False)
                continue
            if cred and cred in ledger:
                prev = ledger[cred]
                results["synced"] += 1
                results["duplicated"] += 1
                emit_receipt(cred, "duplicate", prev.get("entry_id"),
                             str(prev.get("reg_no") or reg_no), module_name, remember=False)
                continue
            pending_by_module.setdefault(module_name, []).append((item, cred, reg_no))

        # 逐模块写入（每个模块一个独立事务）；同登记编号去重在事务内判定
        for module_name, items in pending_by_module.items():
            try:
                with store.edit(module_name):
                    rows = store.rows(module_name)
                    by_reg_no: dict[str, dict[str, Any]] = {}
                    for row in rows:
                        existing_no = str(row.get("登记编号") or "").strip()
                        if existing_no:
                            by_reg_no[existing_no] = row
                    for item, cred, reg_no in items:
                        if reg_no and reg_no in by_reg_no:
                            hit = by_reg_no[reg_no]
                            results["synced"] += 1
                            results["duplicated"] += 1
                            emit_receipt(cred, "duplicate", hit["id"], reg_no, module_name)
                            continue
                        values = {k: v for k, v in item.items() if not k.startswith("_")}
                        new_id = max((int(r.get("id", 0)) for r in rows), default=0) + 1
                        entry: dict[str, Any] = {"id": new_id, "status": "草稿", "pending": True, "abnormal": False}
                        entry.update(values)
                        for field in ["登记编号", "负责人", "生效版本", "备注说明"]:
                            if field not in entry:
                                entry[field] = f"离线同步-{new_id}"
                        entry["登记凭据"] = cred
                        rows.append(entry)
                        if reg_no:
                            by_reg_no[reg_no] = entry
                        results["synced"] += 1
                        results["accepted"] += 1
                        emit_receipt(cred, "accepted", new_id,
                                     str(entry.get("登记编号") or reg_no), module_name)
                        route_id = item.get("_route_id")
                        if route_id:
                            cross_links.append((module_name, new_id, route_id))
            except Exception as e:
                results["failed"] += len(items)
                results["errors"].append(f"写入 {module_name} 失败：{str(e)}")

        # 跨模块关联（在事务外进行）
        for module_name, entry_id, route_id in cross_links:
            try:
                if module_name == "water_sample":
                    store.link_sample_to_route(entry_id, route_id)
                elif module_name == "species":
                    store.link_species_to_route(entry_id, route_id)
            except Exception as e:
                results["errors"].append(f"关联失败 {module_name}:{entry_id}->{route_id}: {str(e)}")

        # 签收台账落账：每张凭据只记首次受理结果
        if ledger_additions:
            with store.edit(RECEIPT_MODULE):
                receipt_rows = store.rows(RECEIPT_MODULE)
                known = {str(r.get("cred")) for r in receipt_rows}
                next_id = max((int(r.get("id", 0)) for r in receipt_rows), default=0) + 1
                for receipt in ledger_additions:
                    if receipt["cred"] in known:
                        continue
                    known.add(receipt["cred"])
                    receipt_rows.append({"id": next_id, **receipt})
                    next_id += 1

        # 记录同步日志
        with store.edit(self.MODULE):
            sync_rows = store.rows(self.MODULE)
            sync_id = max((int(r.get("id", 0)) for r in sync_rows), default=0) + 1
            summary = f"同步成功{results['synced']}条，失败{results['failed']}条"
            if results["duplicated"]:
                summary += f"，去重{results['duplicated']}条"
            sync_record = {
                "id": sync_id,
                "status": "已确认",
                "pending": False,
                "abnormal": results["failed"] > 0,
                "同步类型": "批量回传",
                "数据条数": str(len(batch_data)),
                "创建时间": now,
                "完成时间": now,
                "登记编号": f"OFFL-{sync_id:04d}",
                "负责人": "离线客户端",
                "生效版本": "v1.0",
                "备注说明": summary,
            }
            sync_rows.append(sync_record)
            results["sync_id"] = sync_id

        return results

    def check_receipts(self, creds: list[str]) -> list[dict[str, Any]]:
        """签收核对：按凭据查询服务端受理状态，供迟到回条补登。"""
        store.ensure_module(RECEIPT_MODULE)
        ledger = {
            str(row.get("cred")): row
            for row in store.rows(RECEIPT_MODULE)
            if row.get("cred")
        }
        receipts: list[dict[str, Any]] = []
        for cred in creds:
            hit = ledger.get(str(cred))
            if hit:
                receipts.append({
                    "cred": cred,
                    "result": hit.get("result", "accepted"),
                    "entry_id": hit.get("entry_id"),
                    "reg_no": hit.get("reg_no", ""),
                    "module": hit.get("module", ""),
                })
            else:
                receipts.append({
                    "cred": cred, "result": "unknown",
                    "entry_id": None, "reg_no": "", "module": "",
                })
        return receipts

    def get_pending_syncs(self) -> list[dict[str, Any]]:
        """获取等待同步的队列。"""
        rows = store.rows(self.MODULE)
        return [r for r in rows if r.get("status") in ("草稿", "待确认")]

    def get_latest_syncs(self, limit: int = 10) -> list[dict[str, Any]]:
        """获取最近的同步记录。"""
        rows = store.rows(self.MODULE)
        confirmed = [r for r in rows if r.get("status") == "已确认"]
        return sorted(confirmed, key=lambda r: r.get("创建时间", ""), reverse=True)[:limit]
