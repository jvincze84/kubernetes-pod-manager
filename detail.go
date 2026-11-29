// Pod részletek (`kubectl describe pod` jellegű nézet) és a pod YAML.
package main

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/yaml"
)

type kv struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type ownerInfo struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
	// Workload: a frontend nézetre linkelhető workload (ReplicaSet esetén a Deployment).
	WorkloadKind string `json:"workloadKind,omitempty"`
	WorkloadName string `json:"workloadName,omitempty"`
}

type condInfo struct {
	Type    string    `json:"type"`
	Status  string    `json:"status"`
	Changed time.Time `json:"changed"`
	Reason  string    `json:"reason,omitempty"`
	Message string    `json:"message,omitempty"`
}

type stateInfo struct {
	State    string     `json:"state"` // Running | Waiting | Terminated
	Reason   string     `json:"reason,omitempty"`
	Message  string     `json:"message,omitempty"`
	ExitCode *int32     `json:"exitCode,omitempty"`
	Signal   int32      `json:"signal,omitempty"`
	Started  *time.Time `json:"started,omitempty"`
	Finished *time.Time `json:"finished,omitempty"`
}

type containerDetail struct {
	Name        string     `json:"name"`
	Kind        string     `json:"kind"` // container | init | ephemeral
	Sidecar     bool       `json:"sidecar,omitempty"`
	Image       string     `json:"image"`
	ImageID     string     `json:"imageID,omitempty"`
	ContainerID string     `json:"containerID,omitempty"`
	Ports       []string   `json:"ports,omitempty"`
	Command     []string   `json:"command,omitempty"`
	Args        []string   `json:"args,omitempty"`
	State       stateInfo  `json:"state"`
	LastState   *stateInfo `json:"lastState,omitempty"`
	Ready       bool       `json:"ready"`
	Started     *bool      `json:"started,omitempty"`
	Restarts    int32      `json:"restarts"`
	Requests    []kv       `json:"requests,omitempty"`
	Limits      []kv       `json:"limits,omitempty"`
	Env         []kv       `json:"env,omitempty"`
	EnvFrom     []string   `json:"envFrom,omitempty"`
	Mounts      []string   `json:"mounts,omitempty"`
	Liveness    string     `json:"liveness,omitempty"`
	Readiness   string     `json:"readiness,omitempty"`
	Startup     string     `json:"startup,omitempty"`
}

type volumeInfo struct {
	Name   string `json:"name"`
	Type   string `json:"type"`
	Source string `json:"source,omitempty"`
}

type eventInfo struct {
	Type    string    `json:"type"`
	Reason  string    `json:"reason"`
	Time    time.Time `json:"time"`
	Count   int32     `json:"count"`
	From    string    `json:"from"`
	Message string    `json:"message"`
}

type podDetail struct {
	Name           string            `json:"name"`
	Namespace      string            `json:"namespace"`
	UID            string            `json:"uid"`
	Node           string            `json:"node"`
	Status         string            `json:"status"`
	Phase          string            `json:"phase"`
	Ready          string            `json:"ready"`
	Reason         string            `json:"reason,omitempty"`
	Message        string            `json:"message,omitempty"`
	IPs            []string          `json:"ips"`
	HostIP         string            `json:"hostIP,omitempty"`
	QoS            string            `json:"qos"`
	ServiceAccount string            `json:"serviceAccount"`
	PriorityClass  string            `json:"priorityClass,omitempty"`
	Priority       *int32            `json:"priority,omitempty"`
	RestartPolicy  string            `json:"restartPolicy"`
	GracePeriod    *int64            `json:"gracePeriod,omitempty"`
	Created        time.Time         `json:"created"`
	StartTime      *time.Time        `json:"startTime,omitempty"`
	Deleted        *time.Time        `json:"deleted,omitempty"`
	Labels         map[string]string `json:"labels"`
	Annotations    map[string]string `json:"annotations"`
	Owner          *ownerInfo        `json:"owner,omitempty"`
	Conditions     []condInfo        `json:"conditions"`
	Containers     []containerDetail `json:"containers"`
	Volumes        []volumeInfo      `json:"volumes"`
	NodeSelector   map[string]string `json:"nodeSelector"`
	Tolerations    []string          `json:"tolerations"`
	Affinity       any               `json:"affinity,omitempty"`
	Events         []eventInfo       `json:"events"`
	EventsError    string            `json:"eventsError,omitempty"`
}

func timePtr(t *metav1.Time) *time.Time {
	if t == nil || t.IsZero() {
		return nil
	}
	v := t.Time
	return &v
}

func toStateInfo(st corev1.ContainerState) stateInfo {
	switch {
	case st.Running != nil:
		return stateInfo{State: "Running", Started: timePtr(&st.Running.StartedAt)}
	case st.Terminated != nil:
		t := st.Terminated
		code := t.ExitCode
		return stateInfo{State: "Terminated", Reason: t.Reason, Message: t.Message, ExitCode: &code, Signal: t.Signal,
			Started: timePtr(&t.StartedAt), Finished: timePtr(&t.FinishedAt)}
	case st.Waiting != nil:
		return stateInfo{State: "Waiting", Reason: st.Waiting.Reason, Message: st.Waiting.Message}
	}
	return stateInfo{State: "Waiting"}
}

func resourceList(rl corev1.ResourceList) []kv {
	out := make([]kv, 0, len(rl))
	for k, v := range rl {
		out = append(out, kv{string(k), v.String()})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

func envValue(e corev1.EnvVar) string {
	if e.ValueFrom == nil {
		return e.Value
	}
	switch v := e.ValueFrom; {
	case v.SecretKeyRef != nil:
		return fmt.Sprintf("<set to the key '%s' of secret '%s'>", v.SecretKeyRef.Key, v.SecretKeyRef.Name)
	case v.ConfigMapKeyRef != nil:
		return fmt.Sprintf("<set to the key '%s' of config map '%s'>", v.ConfigMapKeyRef.Key, v.ConfigMapKeyRef.Name)
	case v.FieldRef != nil:
		return fmt.Sprintf("(%s)", v.FieldRef.FieldPath)
	case v.ResourceFieldRef != nil:
		return fmt.Sprintf("(%s)", v.ResourceFieldRef.Resource)
	}
	return "<unknown source>"
}

func probeString(p *corev1.Probe) string {
	if p == nil {
		return ""
	}
	var h string
	switch {
	case p.HTTPGet != nil:
		scheme := strings.ToLower(string(p.HTTPGet.Scheme))
		if scheme == "" {
			scheme = "http"
		}
		h = fmt.Sprintf("http-get %s://:%s%s", scheme, p.HTTPGet.Port.String(), p.HTTPGet.Path)
	case p.TCPSocket != nil:
		h = "tcp-socket :" + p.TCPSocket.Port.String()
	case p.Exec != nil:
		h = "exec [" + strings.Join(p.Exec.Command, " ") + "]"
	case p.GRPC != nil:
		h = fmt.Sprintf("grpc :%d", p.GRPC.Port)
	default:
		h = "unknown"
	}
	return fmt.Sprintf("%s delay=%ds timeout=%ds period=%ds #success=%d #failure=%d",
		h, p.InitialDelaySeconds, max(p.TimeoutSeconds, 1), max(p.PeriodSeconds, 1), max(p.SuccessThreshold, 1), max(p.FailureThreshold, 3))
}

func volumeSource(v corev1.Volume) (typ, src string) {
	switch s := v.VolumeSource; {
	case s.ConfigMap != nil:
		return "ConfigMap", s.ConfigMap.Name
	case s.Secret != nil:
		return "Secret", s.Secret.SecretName
	case s.PersistentVolumeClaim != nil:
		return "PersistentVolumeClaim", s.PersistentVolumeClaim.ClaimName
	case s.EmptyDir != nil:
		var parts []string
		if s.EmptyDir.Medium != "" {
			parts = append(parts, "medium="+string(s.EmptyDir.Medium))
		}
		if s.EmptyDir.SizeLimit != nil {
			parts = append(parts, "sizeLimit="+s.EmptyDir.SizeLimit.String())
		}
		return "EmptyDir", strings.Join(parts, " ")
	case s.HostPath != nil:
		return "HostPath", s.HostPath.Path
	case s.Projected != nil:
		var parts []string
		for _, p := range s.Projected.Sources {
			switch {
			case p.ConfigMap != nil:
				parts = append(parts, "configMap:"+p.ConfigMap.Name)
			case p.Secret != nil:
				parts = append(parts, "secret:"+p.Secret.Name)
			case p.ServiceAccountToken != nil:
				parts = append(parts, "serviceAccountToken")
			case p.DownwardAPI != nil:
				parts = append(parts, "downwardAPI")
			default:
				parts = append(parts, "other")
			}
		}
		return "Projected", strings.Join(parts, ", ")
	case s.DownwardAPI != nil:
		return "DownwardAPI", ""
	case s.NFS != nil:
		return "NFS", s.NFS.Server + ":" + s.NFS.Path
	case s.CSI != nil:
		return "CSI", s.CSI.Driver
	case s.Ephemeral != nil:
		return "Ephemeral", "generic ephemeral volume"
	}
	return "Other", ""
}

func ownerOf(p *corev1.Pod) *ownerInfo {
	ref := metav1.GetControllerOf(p)
	if ref == nil {
		return nil
	}
	o := &ownerInfo{Kind: ref.Kind, Name: ref.Name}
	switch ref.Kind {
	case "StatefulSet", "DaemonSet":
		o.WorkloadKind, o.WorkloadName = strings.ToLower(ref.Kind), ref.Name
	case "ReplicaSet":
		// A ReplicaSet neve <deployment>-<pod-template-hash>; így nem kell új API hívás.
		if h := p.Labels["pod-template-hash"]; h != "" && strings.HasSuffix(ref.Name, "-"+h) {
			o.WorkloadKind, o.WorkloadName = "deployment", strings.TrimSuffix(ref.Name, "-"+h)
		}
	}
	return o
}

func tolerationString(t corev1.Toleration) string {
	s := t.Key
	if t.Operator == corev1.TolerationOpExists {
		if s == "" {
			s = "op=Exists"
		} else {
			s += " op=Exists"
		}
	} else if t.Key != "" || t.Value != "" {
		s += "=" + t.Value
	}
	if t.Effect != "" {
		s += ":" + string(t.Effect)
	}
	if t.TolerationSeconds != nil {
		s += fmt.Sprintf(" for %ds", *t.TolerationSeconds)
	}
	return s
}

func containerDetails(p *corev1.Pod) []containerDetail {
	out := []containerDetail{}
	add := func(c corev1.Container, kind string, cs *corev1.ContainerStatus) {
		d := containerDetail{
			Name: c.Name, Kind: kind, Image: c.Image, Command: c.Command, Args: c.Args,
			State:    stateInfo{State: "Waiting"},
			Requests: resourceList(c.Resources.Requests), Limits: resourceList(c.Resources.Limits),
			Liveness: probeString(c.LivenessProbe), Readiness: probeString(c.ReadinessProbe), Startup: probeString(c.StartupProbe),
		}
		if kind == "init" && c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways {
			d.Sidecar = true
		}
		for _, pt := range c.Ports {
			proto := string(pt.Protocol)
			if proto == "" {
				proto = "TCP"
			}
			s := fmt.Sprintf("%d/%s", pt.ContainerPort, proto)
			if pt.Name != "" {
				s += " (" + pt.Name + ")"
			}
			d.Ports = append(d.Ports, s)
		}
		for _, e := range c.Env {
			d.Env = append(d.Env, kv{e.Name, envValue(e)})
		}
		for _, ef := range c.EnvFrom {
			switch {
			case ef.ConfigMapRef != nil:
				d.EnvFrom = append(d.EnvFrom, "configMap: "+ef.ConfigMapRef.Name+ef.Prefix)
			case ef.SecretRef != nil:
				d.EnvFrom = append(d.EnvFrom, "secret: "+ef.SecretRef.Name+ef.Prefix)
			}
		}
		for _, m := range c.VolumeMounts {
			s := m.MountPath + " from " + m.Name
			if m.ReadOnly {
				s += " (ro)"
			} else {
				s += " (rw)"
			}
			if m.SubPath != "" {
				s += " subPath=" + m.SubPath
			}
			d.Mounts = append(d.Mounts, s)
		}
		if cs != nil {
			d.ImageID, d.ContainerID = cs.ImageID, cs.ContainerID
			d.State = toStateInfo(cs.State)
			if cs.LastTerminationState.Terminated != nil {
				ls := toStateInfo(cs.LastTerminationState)
				d.LastState = &ls
			}
			d.Ready, d.Started, d.Restarts = cs.Ready, cs.Started, cs.RestartCount
		}
		out = append(out, d)
	}
	find := func(list []corev1.ContainerStatus, name string) *corev1.ContainerStatus {
		for i := range list {
			if list[i].Name == name {
				return &list[i]
			}
		}
		return nil
	}
	for _, c := range p.Spec.InitContainers {
		add(c, "init", find(p.Status.InitContainerStatuses, c.Name))
	}
	for _, c := range p.Spec.Containers {
		add(c, "container", find(p.Status.ContainerStatuses, c.Name))
	}
	for _, ec := range p.Spec.EphemeralContainers {
		add(corev1.Container(ec.EphemeralContainerCommon), "ephemeral", find(p.Status.EphemeralContainerStatuses, ec.Name))
	}
	return out
}

func buildPodDetail(p *corev1.Pod, events []corev1.Event) podDetail {
	pi := toPodInfo(p)
	d := podDetail{
		Name: p.Name, Namespace: p.Namespace, UID: string(p.UID), Node: p.Spec.NodeName,
		Status: pi.Status, Phase: pi.Phase, Ready: pi.Ready, Reason: p.Status.Reason, Message: p.Status.Message,
		IPs: []string{}, HostIP: p.Status.HostIP, QoS: string(p.Status.QOSClass), ServiceAccount: p.Spec.ServiceAccountName,
		PriorityClass: p.Spec.PriorityClassName, Priority: p.Spec.Priority, RestartPolicy: string(p.Spec.RestartPolicy),
		GracePeriod: p.Spec.TerminationGracePeriodSeconds, Created: p.CreationTimestamp.Time,
		StartTime: timePtr(p.Status.StartTime), Deleted: timePtr(p.DeletionTimestamp),
		Labels: p.Labels, Annotations: map[string]string{}, Owner: ownerOf(p),
		Conditions: []condInfo{}, Volumes: []volumeInfo{}, Tolerations: []string{},
		NodeSelector: p.Spec.NodeSelector, Events: []eventInfo{},
	}
	for _, ip := range p.Status.PodIPs {
		d.IPs = append(d.IPs, ip.IP)
	}
	if len(d.IPs) == 0 && p.Status.PodIP != "" {
		d.IPs = append(d.IPs, p.Status.PodIP)
	}
	for k, v := range p.Annotations {
		// Hatalmas, és a YAML nézetben úgyis látszik.
		if k != "kubectl.kubernetes.io/last-applied-configuration" {
			d.Annotations[k] = v
		}
	}
	for _, c := range p.Status.Conditions {
		d.Conditions = append(d.Conditions, condInfo{Type: string(c.Type), Status: string(c.Status),
			Changed: c.LastTransitionTime.Time, Reason: c.Reason, Message: c.Message})
	}
	d.Containers = containerDetails(p)
	for _, v := range p.Spec.Volumes {
		t, s := volumeSource(v)
		d.Volumes = append(d.Volumes, volumeInfo{Name: v.Name, Type: t, Source: s})
	}
	for _, t := range p.Spec.Tolerations {
		d.Tolerations = append(d.Tolerations, tolerationString(t))
	}
	if p.Spec.Affinity != nil {
		d.Affinity = p.Spec.Affinity
	}

	sort.SliceStable(events, func(i, j int) bool { return eventTime(&events[i]).Before(eventTime(&events[j])) })
	for i := range events {
		e := &events[i]
		from := e.Source.Component
		if from == "" {
			from = e.ReportingController
		}
		count := e.Count
		if count == 0 && e.Series != nil {
			count = e.Series.Count
		}
		d.Events = append(d.Events, eventInfo{Type: e.Type, Reason: e.Reason, Time: eventTime(e),
			Count: max(count, 1), From: from, Message: e.Message})
	}
	return d
}

func eventTime(e *corev1.Event) time.Time {
	switch {
	case e.Series != nil && !e.Series.LastObservedTime.IsZero():
		return e.Series.LastObservedTime.Time
	case !e.LastTimestamp.IsZero():
		return e.LastTimestamp.Time
	case !e.EventTime.IsZero():
		return e.EventTime.Time
	}
	return e.CreationTimestamp.Time
}

func (s *server) getPodDetail(w http.ResponseWriter, r *http.Request) {
	ns, name := r.PathValue("ns"), r.PathValue("pod")
	ctx := r.Context()
	p, err := s.cs.CoreV1().Pods(ns).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		writeK8sErr(w, err)
		return
	}
	evs, evErr := s.cs.CoreV1().Events(ns).List(ctx, metav1.ListOptions{
		FieldSelector: fmt.Sprintf("involvedObject.kind=Pod,involvedObject.name=%s,involvedObject.uid=%s", name, p.UID),
	})
	var items []corev1.Event
	if evErr == nil {
		items = evs.Items
	}
	d := buildPodDetail(p, items)
	if evErr != nil {
		// Az események hiánya (pl. hiányzó RBAC) nem akadályozza a részletek megjelenítését.
		d.EventsError = evErr.Error()
	}
	writeJSON(w, http.StatusOK, d)
}

// getPodYAML a pod manifestjét adja vissza YAML-ban, managedFields nélkül.
func (s *server) getPodYAML(w http.ResponseWriter, r *http.Request) {
	p, err := s.cs.CoreV1().Pods(r.PathValue("ns")).Get(r.Context(), r.PathValue("pod"), metav1.GetOptions{})
	if err != nil {
		writeK8sErr(w, err)
		return
	}
	p.ManagedFields = nil
	p.APIVersion, p.Kind = "v1", "Pod"
	out, err := yaml.Marshal(p)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(out)
}
