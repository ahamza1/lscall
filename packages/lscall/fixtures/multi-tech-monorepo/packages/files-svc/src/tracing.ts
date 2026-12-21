import tracer from "dd-trace";

tracer.init({ service: "files-svc", logInjection: true });

export default tracer;
