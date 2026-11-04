export const readStream = async (stream: ReadableStream<Uint8Array>, use: (chunk: string) => void) => {
	const decoder = new TextDecoder();
	const reader = stream.getReader();

	try {
		let result = await reader.read();
		while (!result.done) {
			use(decoder.decode(result.value, { stream: true }));
			result = await reader.read();
		}
		const flush = decoder.decode();
		if (flush) use(flush);
	} catch (error) {
		await reader.cancel(error).catch(() => undefined);
		throw error;
	} finally {
		reader.releaseLock();
	}
};
