import { describe, expect, it } from "vitest";
import { ironArmor } from "../../../testing/skillgame.ts";
import { armorPoints, bestFoodSlot, bestWeaponSlot, bowSlot, weaponDamage } from "./items.ts";

describe("items", () => {
  it("ranks weapons, food and armor", () => {
    expect(bestWeaponSlot([{ typeId: "minecraft:stone_sword", amount: 1 }, { typeId: "minecraft:diamond_sword", amount: 1 }, null])).toMatchObject({ slot: 2, damage: 7 });
    expect(bestWeaponSlot([{ typeId: "minecraft:dirt", amount: 1 }])).toBeUndefined();
    expect(armorPoints(ironArmor.map((a) => a.typeId))).toBe(15);
    const food = [{ typeId: "minecraft:rotten_flesh", amount: 4 }, { typeId: "minecraft:bread", amount: 2 }, { typeId: "minecraft:cooked_beef", amount: 1 }];
    expect(bestFoodSlot(food, 4)?.typeId).toBe("minecraft:cooked_beef");
    // Two missing points: bread wastes less than steak; rotten flesh only when it is all there is.
    expect(bestFoodSlot(food, 18)?.typeId).toBe("minecraft:bread");
    expect(bestFoodSlot([{ typeId: "minecraft:rotten_flesh", amount: 4 }], 10)?.typeId).toBe("minecraft:rotten_flesh");
    expect(bestFoodSlot(food, 20)).toBeUndefined();
  });

  it("ranks 1.26.60 spears, copper gear and common foods", () => {
    expect(weaponDamage("minecraft:wooden_spear")).toBeGreaterThan(1);
    expect(weaponDamage("minecraft:golden_spear")).toBe(weaponDamage("minecraft:wooden_spear"));
    expect(weaponDamage("minecraft:stone_spear")).toBeGreaterThan(weaponDamage("minecraft:wooden_spear"));
    expect(weaponDamage("minecraft:copper_spear")).toBe(weaponDamage("minecraft:stone_spear"));
    expect(weaponDamage("minecraft:iron_spear")).toBeGreaterThan(weaponDamage("minecraft:copper_spear"));
    expect(weaponDamage("minecraft:diamond_spear")).toBeGreaterThan(weaponDamage("minecraft:iron_spear"));
    expect(weaponDamage("minecraft:netherite_spear")).toBeGreaterThan(weaponDamage("minecraft:diamond_spear"));
    expect(bestWeaponSlot([{ typeId: "minecraft:wooden_spear", amount: 1 }, { typeId: "minecraft:copper_spear", amount: 1 }, { typeId: "minecraft:diamond_spear", amount: 1 }])).toMatchObject({
      slot: 3,
      typeId: "minecraft:diamond_spear",
    });
    expect(bestWeaponSlot([{ typeId: "minecraft:wooden_sword", amount: 1 }, { typeId: "minecraft:copper_sword", amount: 1 }])).toMatchObject({
      slot: 2,
      typeId: "minecraft:copper_sword",
    });
    expect(bestWeaponSlot([{ typeId: "minecraft:wooden_axe", amount: 1 }, { typeId: "minecraft:copper_axe", amount: 1 }])).toMatchObject({
      slot: 2,
      typeId: "minecraft:copper_axe",
    });

    expect(armorPoints(["minecraft:copper_helmet", "minecraft:copper_chestplate", "minecraft:copper_leggings", "minecraft:copper_boots"])).toBe(10);

    expect(bestFoodSlot([{ typeId: "minecraft:dried_kelp", amount: 8 }], 19)).toMatchObject({ slot: 1, nutrition: 1 });
    expect(bestFoodSlot([{ typeId: "minecraft:beetroot", amount: 4 }], 19)).toMatchObject({ slot: 1, nutrition: 1 });
    expect(bestFoodSlot([{ typeId: "minecraft:glow_berries", amount: 6 }], 18)).toMatchObject({ slot: 1, nutrition: 2 });
    expect(bestFoodSlot([{ typeId: "minecraft:honey_bottle", amount: 2 }], 14)).toMatchObject({ slot: 1, nutrition: 6 });
    // Honey bottles can be drunk even at full hunger (can_always_eat).
    expect(bestFoodSlot([{ typeId: "minecraft:honey_bottle", amount: 1 }], 20)).toMatchObject({ slot: 1, typeId: "minecraft:honey_bottle" });
  });

  it("finds a bow with arrows from loadout.arrows (main inventory) or falls back to hotbar arrows", () => {
    const bowOnly = [{ typeId: "minecraft:iron_sword", amount: 1 }, { typeId: "minecraft:bow", amount: 1 }, null];
    expect(bowSlot(bowOnly)).toBeUndefined();
    expect(bowSlot({ hotbar: bowOnly, arrows: 24 })).toEqual({ slot: 2, arrows: 24 });
    expect(bowSlot(bowOnly, 12)).toEqual({ slot: 2, arrows: 12 });
    expect(bowSlot({ hotbar: bowOnly, arrows: 0 })).toBeUndefined();
    // Falls back to counting hotbar arrows when loadout.arrows is absent.
    const withHotbarArrows = [{ typeId: "minecraft:bow", amount: 1 }, { typeId: "minecraft:arrow", amount: 9 }];
    expect(bowSlot({ hotbar: withHotbarArrows })).toEqual({ slot: 1, arrows: 9 });
    expect(bowSlot(withHotbarArrows)).toEqual({ slot: 1, arrows: 9 });
  });
});
