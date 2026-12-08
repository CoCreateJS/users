import { queryElements } from "@cocreate/utils";
import "@cocreate/render";

export function renderNotification(data) {
	const templates = queryElements({
		element: document,
		selector: '[template~="notification"]'
	});
	for (const template of templates) template.render?.(data);
}
