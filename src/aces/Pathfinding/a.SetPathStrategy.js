export const config = {
  listName: "Set path strategy",
  displayText: "{my}: Set path strategy to {0}",
  description: "Change how routes are picked. A path being followed is planned again with the new strategy. Balanced: distance and difficulty weighed equally. Shortest Distance: fastest route, momentum jumps included. Safest Route: short hops and drops over long leaps. Ground-Hugging: walk and ride whenever possible. No Falling: never descend by air; slopes, portals and moving platforms only. Walk Only: never jump or fall at all.",
  params: [
    {
      id: "strategy",
      name: "Strategy",
      desc: "Balanced: weighs distance and difficulty. Shortest Distance: the fastest route, taking risks. Safest Route: short hops over long leaps, no timed jumps onto moving platforms. Ground-Hugging: walks and rides wherever it can; long jumps and drops cost the most. No Falling: never drops down. Walk Only: never jumps or falls (walks, rides, slopes and portals only).",
      type: "combo",
      initialValue: "balanced",
      items: [
        { balanced: "Balanced" },
        { shortest: "Shortest Distance" },
        { safest: "Safest Route" },
        { simplest: "Ground-Hugging" },
        { no_drop: "No Falling" },
        { walk_only: "Walk Only" }
      ]
    }
  ]
};

export const expose = true;

export default function (strategy) {
  const next = this._combo(strategy, ["balanced", "shortest", "safest", "simplest", "no_drop", "walk_only"]);
  if (next === this.pathStrategy) return;
  this.pathStrategy = next;
  // A path already being followed was planned under the old strategy: plan
  // it again now, so No Falling and Walk Only never carry out a jump or fall
  // planned before the switch (during a ride the request waits for the ride
  // to end, like any Find path). Patrols plan each leg with the new strategy.
  this._replanForStrategy();
}
