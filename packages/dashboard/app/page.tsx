'use client';

/**
 * page.tsx — Main Dashboard Page (Light Theme Redesign)
 */

import React, { useState, useEffect, useCallback } from 'react';
import {
  AreaChart, Area, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
  PieChart, Pie, Cell, Tooltip as PieTooltip,
} from 'recharts';
import { io, Socket } from 'socket.io-client';
import { format } from 'date-fns';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface Client {
  client_id: string;
  display_name: string;
}

interface LiveStats {
  clientId: string;
  total: number;
  allowed: number;
  denied: number;
  avg_response_ms: number | null;
}

interface DailyPoint {
  date: string;
  total: number;
  allowed: number;
  denied: number;
  avg_response_ms: number | null;
}

interface AnalyticsSummary {
  total_requests: number;
  total_allowed: number;
  total_denied: number;
  overall_avg_response_ms: number;
  denial_rate_pct: number;
}

interface AnalyticsData {
  summary: AnalyticsSummary;
  series: DailyPoint[];
}

// ---------------------------------------------------------------------------
// Custom Recharts tooltip (Light Theme)
// ---------------------------------------------------------------------------
const CustomTooltip = ({ active, payload, label }: {
  active?: boolean;
  payload?: { value: number; name: string; color: string }[];
  label?: string;
}) => {
  if (!active || !payload?.length) return null;
  return (
    <div style={{
      background: '#ffffff', border: '1px solid #e5e7eb',
      boxShadow: '0 4px 20px rgba(0,0,0,0.08)',
      borderRadius: 12, padding: '12px 16px', fontSize: 12,
    }}>
      <p style={{ color: '#6b7280', marginBottom: 8, fontWeight: 700 }}>{label}</p>
      {payload.map((p) => (
        <p key={p.name} style={{ color: p.color, display: 'flex', gap: 12, justifyContent: 'space-between', fontWeight: 600 }}>
          <span>{p.name}</span>
          <span style={{ fontFamily: 'JetBrains Mono, monospace', fontWeight: 800 }}>
            {p.value.toLocaleString()}
          </span>
        </p>
      ))}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Main Component
// ---------------------------------------------------------------------------
export default function DashboardPage() {
  const [clients, setClients]           = useState<Client[]>([]);
  const [selectedClient, setSelectedClient] = useState<string>('');
  const [selectedDays, setSelectedDays]   = useState<10 | 15 | 30>(30);
  const [liveStats, setLiveStats]         = useState<LiveStats | null>(null);
  const [analytics, setAnalytics]         = useState<AnalyticsData | null>(null);
  const [loading, setLoading]             = useState(false);
  const [socket, setSocket]               = useState<Socket | null>(null);
  const [connected, setConnected]         = useState(false);

  useEffect(() => {
    fetch('/api/clients')
      .then((r) => r.json())
      .then((data: Client[]) => {
        setClients(data);
        if (data.length > 0) setSelectedClient(data[0].client_id);
      })
      .catch(console.error);
  }, []);

  useEffect(() => {
    const sock = io({ path: '/socket.io' });
    setSocket(sock);
    sock.on('connect',    () => setConnected(true));
    sock.on('disconnect', () => setConnected(false));
    sock.on('stats:update', (data: LiveStats) => setLiveStats(data));
    return () => { sock.disconnect(); };
  }, []);

  useEffect(() => {
    if (socket && selectedClient) {
      socket.emit('subscribe', selectedClient);
    }
  }, [socket, selectedClient]);

  const fetchAnalytics = useCallback(() => {
    if (!selectedClient) return;
    setLoading(true);
    fetch(`/api/analytics?clientId=${selectedClient}&days=${selectedDays}`)
      .then((r) => r.json())
      .then((data: AnalyticsData) => { setAnalytics(data); setLoading(false); })
      .catch((err) => { console.error(err); setLoading(false); });
  }, [selectedClient, selectedDays]);

  useEffect(() => { fetchAnalytics(); }, [fetchAnalytics]);

  const summary   = analytics?.summary;
  const series    = analytics?.series ?? [];
  const clientObj = clients.find((c) => c.client_id === selectedClient);

  const chartData = series.map((row) => ({
    ...row,
    date: format(new Date(row.date), 'MMM d'),
    allowed: Number(row.allowed),
    denied: Number(row.denied),
    total: Number(row.total),
    avg_response_ms: row.avg_response_ms ? Math.round(Number(row.avg_response_ms)) : null,
  }));

  // Doughnut Data for Top Cards
  const livePieData = liveStats
    ? [
        { name: 'Allowed', value: Number(liveStats.allowed) || 0, color: '#10b981' },
        { name: 'Denied',  value: Number(liveStats.denied)  || 0, color: '#ef4444' },
      ]
    : [];

  const denialRate = summary?.denial_rate_pct ?? 0;
  const passRate = 100 - denialRate;
  
  // Data for Half-Doughnut (Customer Enquiry style)
  const halfDoughnutData = [
    { name: 'Passed', value: passRate, color: '#6366f1' },
    { name: 'Denied', value: denialRate, color: '#ef4444' }
  ];

  return (
    <div className="app-shell">
      {/* Sidebar */}
      <aside className="sidebar">
        <div className="sidebar-logo">
          <div className="sidebar-logo-icon">⚡</div>
          <div>
            <div className="sidebar-logo-text">Rate Limiter</div>
            <div className="sidebar-logo-sub">Global Dashboard</div>
          </div>
        </div>

        <div className="sidebar-section-label">Clients</div>
        {clients.map((c) => (
          <button
            key={c.client_id}
            className={`sidebar-client${selectedClient === c.client_id ? ' active' : ''}`}
            onClick={() => setSelectedClient(c.client_id)}
          >
            <span className="sidebar-dot" />
            {c.display_name}
          </button>
        ))}
      </aside>

      {/* Top Bar */}
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        <header className="topbar">
          <div>
            <div className="topbar-title">
              {clientObj?.display_name ?? 'Select a client'}
            </div>
            <div className="topbar-subtitle">
              Overview and usage analytics
            </div>
          </div>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
            <div className="status-pill">
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: connected ? '#10b981' : '#ef4444' }} />
              {connected ? 'Live' : 'Disconnected'}
            </div>
          </div>
        </header>

        {/* Main Content */}
        <main className="main-content">

          {/* Filter Bar */}
          <div className="filter-bar">
            {([10, 15, 30] as const).map((d) => (
              <button
                key={d}
                className={`filter-btn${selectedDays === d ? ' active' : ''}`}
                onClick={() => setSelectedDays(d)}
              >
                Last {d} days
              </button>
            ))}
            <div style={{ flex: 1 }} />
            <select
              className="filter-select"
              value={selectedClient}
              onChange={(e) => setSelectedClient(e.target.value)}
            >
              {clients.map((c) => (
                <option key={c.client_id} value={c.client_id}>{c.display_name}</option>
              ))}
            </select>
          </div>

          {/* Metric Cards Grid */}
          <div className="metrics-grid">
            <div className="metric-card animate-in">
              <div className="metric-header">
                <div>
                  <div className="metric-value">
                    {loading ? '—' : (Number(summary?.total_requests ?? 0)).toLocaleString()}
                  </div>
                  <div className="metric-sub">Total Requests</div>
                </div>
                <div className="metric-chart-mini">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={[{value:1, color:'#6366f1'}]} innerRadius={18} outerRadius={24} dataKey="value" stroke="none">
                        <Cell fill="#6366f1" />
                      </Pie>
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              </div>
              <div className="metric-footer">
                <span className="bullet indigo"></span> Historical total
              </div>
            </div>

            <div className="metric-card animate-in">
              <div className="metric-header">
                <div>
                  <div className="metric-value">
                    {loading ? '—' : (Number(summary?.total_allowed ?? 0)).toLocaleString()}
                  </div>
                  <div className="metric-sub">Allowed</div>
                </div>
                <div className="metric-chart-mini">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={[{value:1, color:'#10b981'}]} innerRadius={18} outerRadius={24} dataKey="value" stroke="none">
                        <Cell fill="#10b981" />
                      </Pie>
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              </div>
              <div className="metric-footer">
                <span className="bullet emerald"></span> Passed rate limit
              </div>
            </div>

            <div className="metric-card animate-in">
              <div className="metric-header">
                <div>
                  <div className="metric-value">
                    {loading ? '—' : (Number(summary?.total_denied ?? 0)).toLocaleString()}
                  </div>
                  <div className="metric-sub">Denied (429s)</div>
                </div>
                <div className="metric-chart-mini">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={[{value:1, color:'#ef4444'}]} innerRadius={18} outerRadius={24} dataKey="value" stroke="none">
                        <Cell fill="#ef4444" />
                      </Pie>
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              </div>
              <div className="metric-footer">
                <span className="bullet rose"></span> Rejected requests
              </div>
            </div>

            <div className="metric-card animate-in">
              <div className="metric-header">
                <div>
                  <div className="metric-value">
                    {loading ? '—' : summary?.overall_avg_response_ms
                      ? `${Math.round(Number(summary.overall_avg_response_ms))}ms`
                      : '—'}
                  </div>
                  <div className="metric-sub">Avg Latency</div>
                </div>
                <div className="metric-chart-mini">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={[{value:1, color:'#0ea5e9'}]} innerRadius={18} outerRadius={24} dataKey="value" stroke="none">
                        <Cell fill="#0ea5e9" />
                      </Pie>
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              </div>
              <div className="metric-footer">
                <span className="bullet cyan"></span> End-to-end check
              </div>
            </div>
          </div>

          {/* Charts Row */}
          <div className="charts-grid">
            {/* Main Bar Chart (Data Overview) */}
            <div className="chart-card">
              <div className="chart-header">
                <div>
                  <div className="chart-title">Data Overview</div>
                  <div className="chart-subtitle">Allowed vs. Denied requests — {selectedDays} days</div>
                </div>
              </div>
              {loading ? (
                <div className="skeleton" style={{ height: 320 }} />
              ) : (
                <ResponsiveContainer width="100%" height={320}>
                  <BarChart data={chartData} margin={{ top: 10, right: 0, left: -20, bottom: 0 }} barGap={2}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                    <XAxis dataKey="date" tick={{ fill: '#9ca3af', fontSize: 12 }} axisLine={false} tickLine={false} dy={10} />
                    <YAxis tick={{ fill: '#9ca3af', fontSize: 12 }} axisLine={false} tickLine={false} />
                    <Tooltip content={<CustomTooltip />} cursor={{fill: '#f8fafc'}} />
                    <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 13, paddingTop: 20 }} />
                    <Bar dataKey="allowed" name="Allowed" fill="#6366f1" radius={[4, 4, 0, 0]} maxBarSize={40} />
                    <Bar dataKey="denied" name="Denied" fill="#f59e0b" radius={[4, 4, 0, 0]} maxBarSize={40} />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>

            {/* Half Doughnuts (Customer Enquiry style) */}
            <div className="chart-card">
              <div className="chart-header">
                <div>
                  <div className="chart-title">Rate Limit Outcomes</div>
                  <div className="chart-subtitle">Historical ratio</div>
                </div>
              </div>
              
              {loading ? (
                <div className="skeleton" style={{ height: 320 }} />
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', paddingBottom: 40 }}>
                  <ResponsiveContainer width="100%" height={160}>
                    <PieChart>
                      <Pie
                        data={halfDoughnutData}
                        cx="50%"
                        cy="100%"
                        startAngle={180}
                        endAngle={0}
                        innerRadius={80}
                        outerRadius={110}
                        paddingAngle={5}
                        dataKey="value"
                        stroke="none"
                      >
                        {halfDoughnutData.map((entry, index) => (
                          <Cell key={`cell-${index}`} fill={entry.color} />
                        ))}
                      </Pie>
                      <PieTooltip contentStyle={{ background: '#ffffff', borderRadius: 8, boxShadow: '0 4px 20px rgba(0,0,0,0.08)', border: 'none' }} />
                    </PieChart>
                  </ResponsiveContainer>
                  <div style={{ textAlign: 'center', marginTop: -30 }}>
                    <div style={{ fontSize: 32, fontWeight: 800, color: '#1f2937' }}>
                      {passRate.toFixed(1)}%
                    </div>
                    <div style={{ fontSize: 13, color: '#6b7280', fontWeight: 500 }}>Pass Rate</div>
                  </div>
                  
                  <div style={{ display: 'flex', gap: 24, marginTop: 40 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, color: '#4b5563' }}>
                      <span className="bullet indigo"></span> Allowed
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, color: '#4b5563' }}>
                      <span className="bullet rose"></span> Denied
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="charts-row-2">
            {/* Live Pie Chart (Audiences style) */}
            <div className="chart-card">
              <div className="chart-header">
                <div>
                  <div className="chart-title">Live Traffic</div>
                  <div className="chart-subtitle">60s rolling window</div>
                </div>
                <span style={{ fontSize: 12, fontWeight: 600, color: '#ef4444', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span className="live-dot" /> Live
                </span>
              </div>

              {liveStats ? (
                <div style={{ display: 'flex', alignItems: 'center', marginTop: 20 }}>
                  <div style={{ width: '50%', height: 200 }}>
                    <ResponsiveContainer width="100%" height="100%">
                      <PieChart>
                        <Pie
                          data={livePieData}
                          innerRadius={60}
                          outerRadius={80}
                          paddingAngle={3}
                          dataKey="value"
                          stroke="none"
                        >
                          {livePieData.map((entry, i) => (
                            <Cell key={i} fill={entry.color} />
                          ))}
                        </Pie>
                        <PieTooltip contentStyle={{ background: '#ffffff', borderRadius: 8, boxShadow: '0 4px 20px rgba(0,0,0,0.08)', border: 'none' }} />
                      </PieChart>
                    </ResponsiveContainer>
                  </div>
                  <div style={{ width: '50%', display: 'flex', flexDirection: 'column', gap: 24, paddingLeft: 20 }}>
                    <div>
                      <div style={{ fontSize: 28, fontWeight: 800, color: '#1f2937' }}>
                        {Number(liveStats.allowed).toLocaleString()}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#6b7280', fontWeight: 500 }}>
                        <span className="bullet emerald"></span> Allowed
                      </div>
                    </div>
                    <div>
                      <div style={{ fontSize: 28, fontWeight: 800, color: '#1f2937' }}>
                        {Number(liveStats.denied).toLocaleString()}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#6b7280', fontWeight: 500 }}>
                        <span className="bullet rose"></span> Denied
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="skeleton" style={{ height: 200, marginTop: 20 }} />
              )}
            </div>

            {/* Average Response Time (Sales style Line Chart) */}
            <div className="chart-card">
              <div className="chart-header">
                <div>
                  <div className="chart-title">Performance</div>
                  <div className="chart-subtitle">End-to-end check latency (ms)</div>
                </div>
              </div>
              {loading ? (
                <div className="skeleton" style={{ height: 200 }} />
              ) : (
                <ResponsiveContainer width="100%" height={220}>
                  <AreaChart data={chartData} margin={{ top: 10, right: 0, left: -20, bottom: 0 }}>
                    <defs>
                      <linearGradient id="grad-latency" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%"  stopColor="#0ea5e9" stopOpacity={0.2} />
                        <stop offset="95%" stopColor="#0ea5e9" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                    <XAxis dataKey="date" tick={{ fill: '#9ca3af', fontSize: 12 }} axisLine={false} tickLine={false} dy={10} />
                    <YAxis tick={{ fill: '#9ca3af', fontSize: 12 }} axisLine={false} tickLine={false} unit="ms" />
                    <Tooltip content={<CustomTooltip />} />
                    <Area type="monotone" dataKey="avg_response_ms" name="Latency (ms)" stroke="#0ea5e9" strokeWidth={3} fill="url(#grad-latency)" activeDot={{ r: 6, fill: '#0ea5e9', stroke: '#fff', strokeWidth: 2 }} />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </div>
          </div>

        </main>
      </div>
    </div>
  );
}
