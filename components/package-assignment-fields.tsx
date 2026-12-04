"use client";

import { useState } from "react";
import { SettingsSelect } from "./settings-select";

type Selection = number | "";
type AreaOption = { id: number; label: string };
type OwnerOption = { id: number; label: string; areaIds: number[] };

export function PackageAssignmentFields({ areas, owners }: { areas: AreaOption[]; owners: OwnerOption[] }) {
  const [{ areaId, ownerId }, setAssignment] = useState<{ areaId: Selection; ownerId: Selection }>({
    areaId: areas.length === 1 ? areas[0].id : "",
    ownerId: "",
  });
  const [announcement, setAnnouncement] = useState("");
  const owner = owners.find(({ id }) => id === ownerId);
  const needsAreaChoice = areaId === "" && owner !== undefined;
  const areaOptions = needsAreaChoice ? areas.filter(({ id }) => owner.areaIds.includes(id)) : areas;
  const ownerOptions = areaId === "" ? owners : owners.filter(({ areaIds }) => areaIds.includes(areaId));

  function selectArea(nextAreaId: Selection) {
    const keepsOwner = nextAreaId !== "" && owner?.areaIds.includes(nextAreaId);
    setAssignment({ areaId: nextAreaId, ownerId: keepsOwner ? ownerId : "" });
    setAnnouncement(owner && !keepsOwner ? "已清除原责任人，请重新选择。" : "");
  }

  function selectOwner(nextOwnerId: Selection) {
    const nextOwner = owners.find(({ id }) => id === nextOwnerId);
    const assignedAreaId = nextOwner?.areaIds.length === 1 ? nextOwner.areaIds[0] : "";
    const nextAreaId = areaId || assignedAreaId;
    setAssignment({ areaId: nextAreaId, ownerId: nextOwnerId });
    const selectedArea = areaId === "" ? areas.find(({ id }) => id === assignedAreaId) : undefined;
    setAnnouncement(selectedArea ? `已选择责任田：${selectedArea.label}` : "");
  }

  return (
    <>
      <SettingsSelect name="areaId" label="责任田" options={areaOptions}
        value={areaId} onValueChange={selectArea} clearable={areas.length > 1}
        status={needsAreaChoice ? "该责任人属于多个责任田，请选择一个。" : undefined} />
      <SettingsSelect name="ownerId" label="责任人" options={ownerOptions}
        value={ownerId} onValueChange={selectOwner} clearable dialogSearchPlaceholder="姓名或工号"
        status={ownerOptions.length === 0 ? "该责任田暂无启用人员，请切换责任田或先配置成员。" : undefined} />
      <span className="sr-only" role="status">{announcement}</span>
    </>
  );
}
