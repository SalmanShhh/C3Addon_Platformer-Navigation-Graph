export const config = {
  listName: "Add hazard tag",
  displayText: "{my}: Add hazard tag {0} [Severity: {1}]",
  description: "Turn every object with an instance tag into a hazard, automatically. Objects given the tag or created later become hazards too, and an object that loses the tag stops being one. Each hazard matches its object's collision shape, like 'Add hazard from object'. Adding the same tag again changes its severity.",
  params: [
    { id: "tag", name: "Tag", desc: "The instance tag to look for, as set in the object's Tags property or with 'Set instance tags'.", type: "string", initialValue: "\"hazard\"" },
    { id: "severity", name: "Severity", desc: "The hazard severity. Higher values are more dangerous.", type: "number", initialValue: "10" }
  ]
};

export const expose = true;

export default function (tag, severity) {
  this.aceAddHazardTag(tag, severity);
}
