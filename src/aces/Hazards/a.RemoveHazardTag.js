export const config = {
  listName: "Remove hazard tag",
  displayText: "{my}: Remove hazard tag {0}",
  description: "Stop turning objects with an instance tag into hazards, and remove the hazards it added. Hazards added with 'Add hazard from object' stay.",
  params: [
    { id: "tag", name: "Tag", desc: "The instance tag added with 'Add hazard tag'.", type: "string", initialValue: "\"hazard\"" }
  ]
};

export const expose = true;

export default function (tag) {
  this.aceRemoveHazardTag(tag);
}
