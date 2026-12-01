"""离线队列迁移回滚场景测试（服务端半边）：

场景：新版把 12 只水鸟观测送交服务端，签收回条被压住（客户端未处理）；
部署出错回滚到仍用旧存储格式的兼容版，接班员点"继续"，
旧页面此前留下的 6 只（一笔记录）也同时到达。
核对：
- 12 只的登记核验由首次（新版）提交完成，重交只回 duplicate 回条；
- 6 只那笔能另交，登记编号保持原样；
- 不存在两份已接受的 12 只（正式物种记录不重复）。
"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.store import store  # noqa: E402
from app.services.offline_sync import OfflineSyncService, RECEIPT_MODULE  # noqa: E402
from app.services.species import SpeciesService  # noqa: E402

OBSERVED_AT = "2026-11-30 07:30:00"


def bird_item(index: int, cred_prefix: str = "cred-v2-bird") -> dict:
    """新版队列里的一只水鸟观测（身份字段：登记编号/时间/数量/备注）。"""
    return {
        "_module": "species",
        "_cred": f"{cred_prefix}-{index:02d}",
        "物种名称": "小白鹭",
        "个体数量": "1",
        "观察生境": "浅滩湿地",
        "行为描述": "集群觅食",
        "登记编号": f"BIRD-{index:04d}",
        "负责人": "张监测",
        "生效版本": "v2.0",
        "备注说明": f"晨巡第{index}只",
        "观测时间": OBSERVED_AT,
    }


def six_bird_item() -> dict:
    """旧页面留下的一笔 6 只水鸟记录（兼容版认领后补上凭据）。"""
    return {
        "_module": "species",
        "_cred": "cred-legacy-six-01",
        "物种名称": "夜鹭",
        "个体数量": "6",
        "观察生境": "芦苇荡",
        "行为描述": "停歇",
        "登记编号": "BIRD-0101",
        "负责人": "李监测",
        "生效版本": "v1.0",
        "备注说明": "旧页面补记",
        "观测时间": "2026-11-30 08:10:00",
    }


def species_rows_by_reg_no() -> dict[str, list[dict]]:
    rows: dict[str, list[dict]] = {}
    for row in store.rows("species"):
        rows.setdefault(str(row.get("登记编号") or ""), []).append(row)
    return rows


class TestRollbackCompatibleScenario(unittest.TestCase):
    """新版送交→压住回条→回滚兼容版→继续同步的完整链路。"""

    @classmethod
    def setUpClass(cls):
        cls._db_path = tempfile.mktemp(suffix="_rollback.sqlite3")
        Path(cls._db_path).unlink(missing_ok=True)
        os.environ["WORKBENCH_DB"] = cls._db_path
        import app.store as sm
        sm.store.path = Path(cls._db_path)
        sm.store.__init__()
        cls.sync = OfflineSyncService()
        cls.species = SpeciesService()
        cls.first_entry_ids: dict[str, int] = {}

    @classmethod
    def tearDownClass(cls):
        Path(cls._db_path).unlink(missing_ok=True)

    def test_01_new_version_delivers_12_birds(self):
        """新版送交 12 只水鸟：服务端全部受理并签发回条（回条随后被压住）。"""
        batch = [bird_item(i) for i in range(1, 13)]
        result = self.sync.receive_offline_batch(batch)
        self.assertEqual(result["received"], 12)
        self.assertEqual(result["accepted"], 12)
        self.assertEqual(result["duplicated"], 0)
        self.assertEqual(result["failed"], 0)
        self.assertEqual(len(result["receipts"]), 12)
        for receipt in result["receipts"]:
            self.assertEqual(receipt["result"], "accepted")
            self.assertIsNotNone(receipt["entry_id"])
            type(self).first_entry_ids[receipt["cred"]] = receipt["entry_id"]
        # 身份字段原样落库
        by_reg_no = species_rows_by_reg_no()
        for i in range(1, 13):
            rows = by_reg_no[f"BIRD-{i:04d}"]
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["个体数量"], "1")
            self.assertEqual(rows[0]["观测时间"], OBSERVED_AT)
            self.assertEqual(rows[0]["备注说明"], f"晨巡第{i}只")
            self.assertEqual(rows[0]["登记凭据"], f"cred-v2-bird-{i:02d}")
            self.assertEqual(rows[0]["status"], "草稿")

    def test_02_compat_version_resubmits_12_and_delivers_6(self):
        """回滚兼容版点继续：12 只凭据重交判 duplicate，旧页 6 只另交成功。"""
        batch = [bird_item(i) for i in range(1, 13)] + [six_bird_item()]
        result = self.sync.receive_offline_batch(batch)
        self.assertEqual(result["accepted"], 1)
        self.assertEqual(result["duplicated"], 12)
        self.assertEqual(result["failed"], 0)
        receipts = {r["cred"]: r for r in result["receipts"]}
        # 12 只的登记核验由首次（新版入口）提交完成：回条指向首次的正式记录
        for i in range(1, 13):
            cred = f"cred-v2-bird-{i:02d}"
            self.assertEqual(receipts[cred]["result"], "duplicate")
            self.assertEqual(receipts[cred]["entry_id"], self.first_entry_ids[cred])
        # 6 只那笔另交：accepted，登记编号保持原样
        six = receipts["cred-legacy-six-01"]
        self.assertEqual(six["result"], "accepted")
        self.assertEqual(six["reg_no"], "BIRD-0101")
        type(self).six_entry_id = six["entry_id"]

    def test_03_no_second_copy_of_accepted_12(self):
        """检查没有两份已接受的 12 只：每个登记编号恰好一条正式物种记录。"""
        by_reg_no = species_rows_by_reg_no()
        for i in range(1, 13):
            self.assertEqual(len(by_reg_no[f"BIRD-{i:04d}"]), 1, f"BIRD-{i:04d} 出现重复正式记录")
        self.assertEqual(len(by_reg_no["BIRD-0101"]), 1)
        self.assertEqual(by_reg_no["BIRD-0101"][0]["个体数量"], "6")
        # 正式记录总数 = 种子 4 + 12 + 1
        self.assertEqual(len(store.rows("species")), 4 + 12 + 1)

    def test_04_confirm_12_and_6_keeps_own_number(self):
        """从已送达的 12 只继续确认正式观测；未确认的 6 只留自己的编号。"""
        for entry_id in self.first_entry_ids.values():
            entry, msg = self.species.run_action(entry_id, "登记物种")
            self.assertIsNotNone(entry, msg)
            self.assertEqual(entry["status"], "已确认")
        six = store.find("species", self.six_entry_id)
        self.assertEqual(six["status"], "草稿")
        self.assertEqual(six["登记编号"], "BIRD-0101")
        self.assertEqual(six["个体数量"], "6")

    def test_05_ack_check_returns_all_receipts(self):
        """签收核对：13 张凭据都能查到受理结果，未知凭据报 unknown。"""
        creds = [f"cred-v2-bird-{i:02d}" for i in range(1, 13)]
        creds += ["cred-legacy-six-01", "cred-never-seen"]
        receipts = {r["cred"]: r for r in self.sync.check_receipts(creds)}
        for i in range(1, 13):
            cred = f"cred-v2-bird-{i:02d}"
            self.assertEqual(receipts[cred]["result"], "accepted")
            self.assertEqual(receipts[cred]["entry_id"], self.first_entry_ids[cred])
        self.assertEqual(receipts["cred-legacy-six-01"]["result"], "accepted")
        self.assertEqual(receipts["cred-legacy-six-01"]["entry_id"], self.six_entry_id)
        self.assertEqual(receipts["cred-never-seen"]["result"], "unknown")
        self.assertIsNone(receipts["cred-never-seen"]["entry_id"])

    def test_06_same_observation_two_formats_one_record(self):
        """旧格式和新格式写同一次观测（同登记编号、不同凭据）：只一条正式记录。"""
        first = bird_item(20, cred_prefix="cred-v2-fmt")
        second = bird_item(20, cred_prefix="cred-legacy-fmt")
        r1 = self.sync.receive_offline_batch([first])
        r2 = self.sync.receive_offline_batch([second])
        self.assertEqual(r1["accepted"], 1)
        self.assertEqual(r2["accepted"], 0)
        self.assertEqual(r2["duplicated"], 1)
        self.assertEqual(r2["receipts"][0]["result"], "duplicate")
        self.assertEqual(r2["receipts"][0]["entry_id"], r1["receipts"][0]["entry_id"])
        self.assertEqual(len(species_rows_by_reg_no()["BIRD-0020"]), 1)

    def test_07_legacy_item_without_cred_still_accepted(self):
        """未升级老页面的旧格式条目（无凭据）仍能继续迁入。"""
        legacy = bird_item(30)
        legacy.pop("_cred")
        result = self.sync.receive_offline_batch([legacy])
        self.assertEqual(result["accepted"], 1)
        self.assertEqual(result["failed"], 0)
        rows = species_rows_by_reg_no()["BIRD-0030"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["登记凭据"], "")

    def test_08_receipt_ledger_persisted(self):
        """签收台账落库：每张凭据只记首次受理结果。"""
        ledger = store.rows(RECEIPT_MODULE)
        creds = [r["cred"] for r in ledger]
        self.assertEqual(len(creds), len(set(creds)), "台账中凭据不应重复")
        self.assertIn("cred-v2-bird-01", creds)
        self.assertIn("cred-legacy-six-01", creds)


if __name__ == "__main__":
    unittest.main()
