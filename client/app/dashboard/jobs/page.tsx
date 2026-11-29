"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { DashboardTopBar } from "@/components/dashboard/DashboardTopBar";
import { PageSkeletonGate } from "@/components/skeletons/PageSkeletonGate";
import { JobsPageSkeleton } from "@/components/skeletons/PageSkeletons";
import { api, getErrorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatExperienceLevel, formatJobStatus } from "@/lib/helpers";
import type { Job } from "@/lib/types";
import "./jobs.css";

export default function JobsPage() {
  const { token, isLoading: isAuthLoading } = useAuth();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Errors from actions (e.g. delete) must not hide the list that loaded fine.
  const [actionError, setActionError] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<"status" | "date">("date");
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("desc");
  const [isPageLoading, setIsPageLoading] = useState(true);
  const [deletingJobId, setDeletingJobId] = useState<string | null>(null);

  async function handleDeleteJob(job: Job) {
    if (!token) return;

    const confirmed = window.confirm(
      `Delete "${job.title}"? This will also remove its screening sessions.`
    );
    if (!confirmed) return;

    setDeletingJobId(job._id);
    setActionError(null);

    try {
      await api.deleteJob(job._id, token);
      setJobs((current) => current.filter((item) => item._id !== job._id));
    } catch (err) {
      setActionError(
        getErrorMessage(err, "We couldn't delete this job right now. Please try again."),
      );
    } finally {
      setDeletingJobId(null);
    }
  }

  useEffect(() => {
    if (isAuthLoading) return;
    if (!token) {
      setIsPageLoading(false);
      return;
    }

    let isActive = true;
    setIsPageLoading(true);
    setError(null);

    api
      .getJobs(token)
      .then((result) => {
        if (!isActive) return;
        setJobs(result);
        setError(null);
      })
      .catch((err) => {
        if (!isActive) return;
        setError(
          getErrorMessage(
            err,
            "We couldn't load your jobs right now. Please check your connection and try again.",
          ),
        );
      })
      .finally(() => {
        if (!isActive) return;
        setIsPageLoading(false);
      });

    return () => {
      isActive = false;
    };
  }, [isAuthLoading, token]);

  const sortedJobs = useMemo(() => {
    const next = [...jobs];
    if (sortBy === "status") {
      const order = { active: 0, draft: 1, closed: 2 };
      next.sort((a, b) => {
        const valA = order[a.status] ?? 3;
        const valB = order[b.status] ?? 3;
        return sortDirection === "asc" ? valA - valB : valB - valA;
      });
      return next;
    }

    next.sort((a, b) => {
      const valA = +new Date(a.createdAt);
      const valB = +new Date(b.createdAt);
      return sortDirection === "asc" ? valA - valB : valB - valA;
    });
    return next;
  }, [jobs, sortBy, sortDirection]);

  const handleSort = (field: "status" | "date") => {
    if (sortBy === field) {
      setSortDirection((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(field);
      setSortDirection("desc"); // Default to desc when switching fields
    }
  };

  return (
    <PageSkeletonGate
      skeleton={<JobsPageSkeleton />}
      isLoading={isAuthLoading || isPageLoading}
    >
      <div className="page-container">
        <DashboardTopBar breadcrumbs={["Jobs"]} />

        <section className="jobs-page-shell">
          <div className="jobs-toolbar">
            <h1 className="jobs-heading">Openings</h1>

            <div className="jobs-toolbar__controls">
              <div className="jobs-sort-group">
                <button
                  className={`jobs-sort-btn ${sortBy === "status" ? "jobs-sort-btn--primary" : ""}`}
                  type="button"
                  onClick={() => handleSort("status")}
                >
                  Sort by Status {sortBy === "status" ? (sortDirection === "asc" ? <ArrowUp size={14} /> : <ArrowDown size={14} />) : <ArrowDown size={14} />}
                </button>
                <button
                  className={`jobs-sort-btn ${sortBy === "date" ? "jobs-sort-btn--primary" : ""}`}
                  type="button"
                  onClick={() => handleSort("date")}
                >
                  Sort by Date {sortBy === "date" ? (sortDirection === "asc" ? <ArrowUp size={14} /> : <ArrowDown size={14} />) : <ArrowDown size={14} />}
                </button>
              </div>

              <Link href="/dashboard/jobs/new" className="jobs-create-btn">
                <Plus size={16} /> Create new job
              </Link>
            </div>
          </div>

          {error || actionError ? <p>{error ?? actionError}</p> : null}

          <div className="jobs-grid">
            {!error && !isPageLoading && sortedJobs.length === 0 ? (
              <div className="jobs-empty-state">
                No jobs yet. Create your first job to begin the screening
                process.
              </div>
            ) : null}
            {!error
              ? sortedJobs.map((job) => (
                  <article className="job-card" key={job._id}>
                    <div className="job-card-header">
                      <h2 className="job-title">{job.title}</h2>
                      <span
                        className={
                          job.status === "draft"
                            ? "status-badge-draft"
                            : "status-badge-active"
                        }
                      >
                        {formatJobStatus(job.status)}
                      </span>
                    </div>

                    <p className="job-meta">
                      {job.requiredSkills.length} skills •{" "}
                      {formatExperienceLevel(job.experienceLevel)} •{" "}
                      {job.remote ? "Remote" : "On-site"} • {job.location}
                    </p>

                    <div className="job-card-footnote">
                      <span className="badge-outline">
                        {job.niceToHaveSkills.length} nice-to-have
                      </span>
                      <span className="screened-time">
                        Created {new Date(job.createdAt).toLocaleDateString()}
                      </span>
                    </div>

                    <div className="job-card-divider" />

                    <div className="job-footer">
                      <Link
                        href={`/dashboard/jobs/${job._id}`}
                        className="link-btn"
                      >
                        View job
                      </Link>
                      <button
                        type="button"
                        className="link-btn link-btn--danger"
                        onClick={() => handleDeleteJob(job)}
                        disabled={deletingJobId === job._id}
                      >
                        <Trash2 size={14} />
                        {deletingJobId === job._id ? "Deleting..." : "Delete"}
                      </button>
                    </div>
                  </article>
                ))
              : null}
          </div>
        </section>
      </div>
    </PageSkeletonGate>
  );
}
