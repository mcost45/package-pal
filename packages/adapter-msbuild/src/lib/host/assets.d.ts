declare module '*.dll' {
	const path: string;
	export default path;
}
declare module '*.targets' {
	const content: string;
	export default content;
}
